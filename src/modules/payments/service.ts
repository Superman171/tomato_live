import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Ctx } from '../../context.js';
import { withTx } from '../../lib/db.js';
import { AppError, conflict, notFound } from '../../lib/errors.js';
import { isUuid } from '../../lib/schemas.js';
import { lockOrder } from '../orders/repository.js';
import type { OrderService } from '../orders/service.js';
import { verify } from './signature.js';

export const webhookEvent = z.object({
  id: z.string().min(1).max(255),
  type: z.string().min(1).max(100),
  data: z.object({ order_id: z.string(), amount: z.number() }),
});

export interface WebhookResult {
  received: true;
  duplicate: boolean;
  outcome: 'APPLIED' | 'ALREADY_PAID' | 'REFUND_PENDING' | 'DUPLICATE' | 'IGNORED';
}

export class PaymentService {
  constructor(private readonly ctx: Ctx, private readonly orders: OrderService) {}

  async handleWebhook(raw: Buffer, signature: string | undefined): Promise<WebhookResult> {
    verify(this.ctx.config.PAYMENT_WEBHOOK_SECRET, raw, signature);
    const event = this.parse(raw);
    if (event.type !== 'payment.succeeded') return { received: true, duplicate: false, outcome: 'IGNORED' };

    const bodyHash = createHash('sha256').update(raw).digest('hex');
    const orderId = event.data.order_id;
    const amountPaise = Math.round(event.data.amount * 100);

    const outcome = await withTx(this.ctx.db, async (tx): Promise<WebhookResult['outcome']> => {
      // Claiming the id and applying the payment commit together, so a failed attempt can be retried.
      const claimed = await tx.query(
        'INSERT INTO webhook_events (id, type, body_hash) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [event.id, event.type, bodyHash],
      );
      if (claimed.rowCount === 0) {
        const { rows } = await tx.query('SELECT body_hash FROM webhook_events WHERE id = $1', [event.id]);
        if (rows[0].body_hash !== bodyHash) throw conflict('EVENT_ID_REUSED', 'This event id was already used with a different body');
        return 'DUPLICATE';
      }
      const order = isUuid(orderId) ? await lockOrder(tx, orderId) : null;
      if (!order) throw notFound('Order');
      if (amountPaise !== order.totalPaise) {
        throw new AppError(422, 'AMOUNT_MISMATCH', 'The payment amount does not equal the order total');
      }
      let result: 'APPLIED' | 'ALREADY_PAID' | 'REFUND_PENDING' = 'APPLIED';
      if (order.paymentStatus !== 'PENDING') result = 'ALREADY_PAID';
      else if (order.status === 'CANCELLED') result = 'REFUND_PENDING';
      await tx.query(
        'INSERT INTO payments (event_id, order_id, amount_paise, outcome) VALUES ($1,$2,$3,$4)', [event.id, order.id, amountPaise, result],
      );
      if (result === 'REFUND_PENDING') {
        await tx.query(`UPDATE orders SET payment_status = 'REFUND_PENDING' WHERE id = $1`, [order.id]);
      }
      if (result === 'APPLIED') {
        await tx.query(`UPDATE orders SET payment_status = 'PAID' WHERE id = $1`, [order.id]);
        await this.orders.transition(tx, order, 'ACCEPTED', { id: null, role: 'payment' });
      }
      return result;
    });
    if (outcome === 'APPLIED') this.orders.afterTransition(orderId, 'ACCEPTED');
    return { received: true, duplicate: outcome === 'DUPLICATE', outcome };
  }

  private parse(raw: Buffer) {
    let json: unknown;
    try {
      json = JSON.parse(raw.toString('utf8'));
    } catch {
      throw new AppError(400, 'INVALID_JSON', 'The request body is not valid JSON');
    }
    const parsed = webhookEvent.safeParse(json);
    if (!parsed.success) {
      throw new AppError(400, 'VALIDATION_ERROR', 'The event is not valid', parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })));
    }
    return parsed.data;
  }
}

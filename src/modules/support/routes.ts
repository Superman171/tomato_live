import { z } from 'zod';
import type { App } from '../../app.js';
import type { Ctx } from '../../context.js';
import { AppError, notFound } from '../../lib/errors.js';
import { errorResponses } from '../../lib/schemas.js';
import { actorOf, requireRole } from '../auth/auth.js';
import { listOrders } from '../orders/repository.js';
import type { OrderService } from '../orders/service.js';
import { STATUSES } from '../orders/state-machine.js';
import { SupportService } from './service.js';

export function supportRoutes(app: App, ctx: Ctx, orders: OrderService): void {
  const support = new SupportService(ctx);

  app.post('/api/support/ask', {
    onRequest: requireRole('customer', 'admin'),
    config: { rateLimit: { max: ctx.config.SUPPORT_LIMIT_PER_MINUTE, timeWindow: '1 minute' } },
    preValidation: async (req) => {
      const b = req.body as Record<string, unknown> | null | undefined;
      if (b && typeof b === 'object') {
        b.order_id ??= b.orderId;
        b.question ??= b.message ?? b.query;
      }
    },
    schema: {
      tags: ['support'],
      summary: 'Ask about an order',
      description: 'Answers "where is my order?" and "why is it late?" from live order data read through tools. '
        + 'Without order_id it uses your one active order, or your latest order if none is active.',
      security: [{ bearer: [] }],
      body: z.object({ question: z.string().trim().min(1).max(1000), order_id: z.string().optional() }),
      response: {
        200: z.object({
          answer: z.string(), order_id: z.string(), order_status: z.enum(STATUSES), eta_seconds: z.number().nullable(),
          late: z.boolean(), delay_reason: z.string(), tools_used: z.array(z.string()), source: z.enum(['model', 'template']),
        }),
        ...errorResponses(400, 401, 403, 404, 409),
      },
    },
  }, async (req) => {
    const actor = actorOf(req);
    if (req.body.order_id) return support.ask(await orders.getFor(actor, req.body.order_id), req.body.question);

    const recent = await listOrders(ctx.db, 'o.customer_id = $1 ORDER BY o.created_at DESC LIMIT 20', [actor.id]);
    const active = recent.filter((o) => o.status !== 'DELIVERED' && o.status !== 'CANCELLED');
    if (active.length > 1) {
      throw new AppError(409, 'ORDER_AMBIGUOUS', 'You have several active orders. Send order_id to say which one.', active.map((o) => ({ order_id: o.id, status: o.status })));
    }
    const order = active[0] ?? recent[0];
    if (!order) throw notFound('Order');
    return support.ask(order, req.body.question);
  });
}

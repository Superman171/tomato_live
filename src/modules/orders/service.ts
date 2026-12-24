import { createHash, randomUUID } from 'node:crypto';
import type { Ctx } from '../../context.js';
import { withTx, type Tx } from '../../lib/db.js';
import { AppError, badRequest, conflict, forbidden, notFound } from '../../lib/errors.js';
import { toRupees } from '../../lib/money.js';
import { isUuid } from '../../lib/schemas.js';
import type { Actor } from '../auth/auth.js';
import { releaseOffer } from '../dispatch/offers.js';
import { etaSeconds } from '../tracking/eta.js';
import { priceItems, type CreateOrderInput } from './pricing.js';
import { findItems, findOrder, lockOrder, type Order, type OrderItem } from './repository.js';
import { isLegal, maySet, mayMove, type OrderStatus } from './state-machine.js';

/** Slack added to the first ETA when promising a delivery time. */
const PROMISE_BUFFER_SECONDS = 600;

const TIMESTAMP_COLUMN: Partial<Record<OrderStatus, string>> = {
  ACCEPTED: 'accepted_at', READY: 'ready_at', PICKED_UP: 'picked_up_at', DELIVERED: 'delivered_at', CANCELLED: 'cancelled_at',
};

/** What else changes on the order row with each move. $6 is the promised delivery time in seconds from now. */
const ALSO_SET: Partial<Record<OrderStatus, string>> = {
  ACCEPTED: ', promised_at = clock_timestamp() + make_interval(secs => $6)',
  READY: ', next_dispatch_at = clock_timestamp()',
  CANCELLED: `, rider_id = NULL, payment_status = CASE payment_status WHEN 'PAID' THEN 'REFUND_PENDING' ELSE payment_status END`,
};

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, canonical(v)]));
  }
  return value;
}

export function canView(actor: Actor, order: Order): boolean {
  return actor.role === 'admin' || [order.customerId, order.restaurantId, order.riderId].includes(actor.id);
}

export class OrderService {
  constructor(private readonly ctx: Ctx) {}

  /**
   * The key row and the order commit together. A simultaneous duplicate blocks on the key's unique
   * index until the first request commits, then reads that order back.
   */
  async create(customerId: string, key: string, input: CreateOrderInput): Promise<{ order: Order; items: OrderItem[]; replayed: boolean }> {
    const hash = createHash('sha256').update(JSON.stringify(canonical(input))).digest('hex');
    const { orderId, items } = await withTx(this.ctx.db, async (tx) => {
      const id = randomUUID();
      const claimed = await tx.query(
        `INSERT INTO idempotency_keys (customer_id, key, request_hash, order_id) VALUES ($1,$2,$3,$4)
         ON CONFLICT DO NOTHING`,
        [customerId, key, hash, id],
      );
      if (claimed.rowCount === 0) {
        const { rows } = await tx.query('SELECT request_hash, order_id FROM idempotency_keys WHERE customer_id = $1 AND key = $2', [customerId, key]);
        if (rows[0].request_hash !== hash) {
          throw new AppError(422, 'IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was already used with a different request body');
        }
        return { orderId: rows[0].order_id as string, items: null };
      }
      return { orderId: id, items: await this.insertOrder(tx, id, customerId, input) };
    });
    const order = await findOrder(this.ctx.db, orderId);
    return { order: order!, items: items ?? (await findItems(this.ctx.db, orderId)), replayed: items === null };
  }

  private async insertOrder(tx: Tx, id: string, customerId: string, input: CreateOrderInput): Promise<OrderItem[]> {
    if (!isUuid(input.restaurant_id)) throw notFound('Restaurant');
    // The restaurant, and the address saved on the customer's account.
    const found = (await tx.query(
      `SELECT u.is_eval, c.lat, c.lng FROM restaurants r JOIN users u ON u.id = r.id LEFT JOIN users c ON c.id = $2 WHERE r.id = $1`,
      [input.restaurant_id, customerId],
    )).rows[0];
    if (!found) throw notFound('Restaurant');
    const drop = input.drop ?? { lat: found.lat, lng: found.lng };
    if (drop.lat === null || drop.lng === null) throw badRequest('drop is required: this account has no saved address');

    const lines = await priceItems(tx, input, found.is_eval);
    const total = lines.reduce((sum, l) => sum + l.quantity * l.pricePaise, 0);
    if (total > 100_000_000) throw badRequest('Order total is too large');

    // The order, its first event and its lines in one trip to the database.
    await tx.query(
      `WITH placed AS (
         INSERT INTO orders (id, customer_id, restaurant_id, total_paise, drop_lat, drop_lng) VALUES ($1,$2,$3,$4,$5,$6)
         RETURNING id, customer_id
       ), logged AS (
         INSERT INTO order_events (order_id, from_status, to_status, actor_role, actor_id)
         SELECT id, NULL, 'PLACED', 'customer', customer_id FROM placed
       )
       INSERT INTO order_items (order_id, line, name, quantity, price_paise)
       SELECT placed.id, l.* FROM placed, unnest($7::int[], $8::text[], $9::int[], $10::int[]) AS l`,
      [
        id, customerId, input.restaurant_id, total, drop.lat, drop.lng,
        lines.map((_, i) => i), lines.map((l) => l.name), lines.map((l) => l.quantity), lines.map((l) => l.pricePaise),
      ],
    );
    return lines.map((l) => ({ name: l.name, quantity: l.quantity, price: toRupees(l.pricePaise) }));
  }

  async getFor(actor: Actor, id: string): Promise<Order> {
    const order = await findOrder(this.ctx.db, id);
    if (!order) throw notFound('Order');
    if (!canView(actor, order)) throw forbidden();
    return order;
  }

  async changeStatus(actor: Actor, id: string, to: OrderStatus): Promise<Order> {
    const changed = await withTx(this.ctx.db, async (tx) => {
      const order = await lockOrder(tx, id);
      if (!order) throw notFound('Order');
      if (!canView(actor, order)) throw forbidden();
      // A retried request, common on phone networks: succeed without a second event.
      if (order.status === to && maySet(actor.role, to)) return false;
      if (!isLegal(order.status, to)) throw conflict('INVALID_TRANSITION', `${order.status} cannot move to ${to}`);
      if (!mayMove(actor.role, order.status, to)) throw forbidden(`A ${actor.role} cannot move an order from ${order.status} to ${to}`);
      if (to === 'ACCEPTED' && order.paymentStatus !== 'PAID') {
        throw conflict('PAYMENT_REQUIRED', 'The order can be accepted only after payment succeeds');
      }
      if (to === 'PICKED_UP' && !order.riderId) throw conflict('NO_RIDER_ASSIGNED', 'No rider has accepted this order yet');
      await this.transition(tx, order, to, actor);
      return true;
    });
    if (changed) this.afterTransition(id, to);
    return (await findOrder(this.ctx.db, id))!;
  }

  /** Applies a legal move to a locked order, with its side effects. Call afterTransition once committed. */
  async transition(tx: Tx, order: Order, to: OrderStatus, actor: { id: string | null; role: string }): Promise<void> {
    const params: unknown[] = [order.id, order.status, to, actor.role, actor.id];
    if (to === 'ACCEPTED') {
      const eta = etaSeconds({ ...order, status: 'ACCEPTED', acceptedAt: new Date() }, null) ?? 0;
      params.push(eta + PROMISE_BUFFER_SECONDS);
    }
    // The move and its event in one statement, so the order row is written once and stays locked for less time.
    const { rowCount } = await tx.query(
      `WITH moved AS (
         UPDATE orders SET status = $3::text, ${TIMESTAMP_COLUMN[to]} = clock_timestamp()${ALSO_SET[to] ?? ''}
         WHERE id = $1 AND status = $2::text RETURNING id
       )
       INSERT INTO order_events (order_id, from_status, to_status, actor_role, actor_id)
       SELECT id, $2::text, $3::text, $4, $5 FROM moved`,
      params,
    );
    if (rowCount !== 1) throw conflict('INVALID_TRANSITION', 'The order changed while this request was running');

    if (to === 'READY') await this.ctx.queue.send('dispatch-order', { orderId: order.id }, { tx });
    if (to === 'CANCELLED') await releaseOffer(tx, this.ctx.queue, order.id, 'CANCELLED');
    if (to === 'DELIVERED' && order.riderId) {
      await tx.query('UPDATE riders SET load = load - 1 WHERE id = $1', [order.riderId]);
      await this.ctx.queue.send('rider-available', { riderId: order.riderId }, { tx });
    }
  }

  afterTransition(orderId: string, to: OrderStatus): void {
    if (to === 'READY') this.ctx.queue.wake('dispatch-order');
    if (to === 'DELIVERED' || to === 'CANCELLED') this.ctx.queue.wake('rider-available');
    this.ctx.events.orderChanged(orderId);
  }
}

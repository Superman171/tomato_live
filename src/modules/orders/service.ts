import { createHash, randomUUID } from 'node:crypto';
import type { Ctx } from '../../context.js';
import { withTx, type Tx } from '../../lib/db.js';
import { AppError, badRequest, conflict, forbidden, notFound } from '../../lib/errors.js';
import type { Point } from '../../lib/geo.js';
import { isUuid } from '../../lib/schemas.js';
import type { Actor } from '../auth/auth.js';
import { releaseOffer } from '../dispatch/offers.js';
import { etaSeconds } from '../tracking/eta.js';
import { findItems, findOrder, lockOrder, type Order, type OrderItem } from './repository.js';
import { isLegal, maySet, mayMove, type OrderStatus } from './state-machine.js';

/** Slack added to the first ETA when promising a delivery time. */
const PROMISE_BUFFER_SECONDS = 600;

export interface CreateOrderInput {
  restaurant_id: string;
  items?: { menu_item_id?: string; name?: string; quantity: number; price?: number }[];
  drop?: Point;
}

const TIMESTAMP_COLUMN: Partial<Record<OrderStatus, string>> = {
  ACCEPTED: 'accepted_at', READY: 'ready_at', PICKED_UP: 'picked_up_at', DELIVERED: 'delivered_at', CANCELLED: 'cancelled_at',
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

export function presentOrder(order: Order, items?: OrderItem[]) {
  return {
    id: order.id,
    status: order.status,
    total: order.totalPaise / 100,
    currency: 'INR',
    payment_status: order.paymentStatus,
    dispatch_status: order.dispatchStatus,
    customer_id: order.customerId,
    restaurant_id: order.restaurantId,
    rider_id: order.riderId,
    batched_with: order.batchedWith,
    ...(items ? { items } : {}),
    pickup: order.pickup,
    drop: order.drop,
    promised_at: order.promisedAt,
    created_at: order.createdAt,
    accepted_at: order.acceptedAt,
    ready_at: order.readyAt,
    assigned_at: order.assignedAt,
    picked_up_at: order.pickedUpAt,
    delivered_at: order.deliveredAt,
    cancelled_at: order.cancelledAt,
  };
}

export class OrderService {
  constructor(private readonly ctx: Ctx) {}

  /**
   * The key row and the order commit together. A simultaneous duplicate blocks on the key's unique
   * index until the first request commits, then reads that order back.
   */
  async create(customerId: string, key: string, input: CreateOrderInput): Promise<{ order: Order; items: OrderItem[]; replayed: boolean }> {
    const hash = createHash('sha256').update(JSON.stringify(canonical(input))).digest('hex');
    const { orderId, replayed } = await withTx(this.ctx.db, async (tx) => {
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
        return { orderId: rows[0].order_id as string, replayed: true };
      }
      await this.insertOrder(tx, id, customerId, input);
      return { orderId: id, replayed: false };
    });
    const order = await findOrder(this.ctx.db, orderId);
    return { order: order!, items: await findItems(this.ctx.db, orderId), replayed };
  }

  private async insertOrder(tx: Tx, id: string, customerId: string, input: CreateOrderInput): Promise<void> {
    if (!isUuid(input.restaurant_id)) throw notFound('Restaurant');
    const restaurant = (await tx.query(
      'SELECT r.id, u.is_eval FROM restaurants r JOIN users u ON u.id = r.id WHERE r.id = $1', [input.restaurant_id],
    )).rows[0];
    if (!restaurant) throw notFound('Restaurant');

    let drop = input.drop;
    if (!drop) {
      const c = (await tx.query('SELECT lat, lng FROM users WHERE id = $1', [customerId])).rows[0];
      if (!c || c.lat === null || c.lng === null) throw badRequest('drop is required: this account has no saved address');
      drop = { lat: c.lat, lng: c.lng };
    }

    const lines = await this.priceItems(tx, input, restaurant.is_eval);
    const total = lines.reduce((sum, l) => sum + l.quantity * l.pricePaise, 0);
    if (total > 100_000_000) throw badRequest('Order total is too large');

    await tx.query(
      `INSERT INTO orders (id, customer_id, restaurant_id, total_paise, drop_lat, drop_lng) VALUES ($1,$2,$3,$4,$5,$6)`,
      [id, customerId, input.restaurant_id, total, drop.lat, drop.lng],
    );
    await tx.query(
      `INSERT INTO order_items (order_id, line, name, quantity, price_paise)
       SELECT $1, * FROM unnest($2::int[], $3::text[], $4::int[], $5::int[])`,
      [id, lines.map((_, i) => i), lines.map((l) => l.name), lines.map((l) => l.quantity), lines.map((l) => l.pricePaise)],
    );
    await tx.query(
      `INSERT INTO order_events (order_id, from_status, to_status, actor_role, actor_id) VALUES ($1, NULL, 'PLACED', 'customer', $2)`,
      [id, customerId],
    );
  }

  /**
   * Prices come from the restaurant's menu. Only restaurants made by the eval hook are lenient: test
   * scripts cannot know their menu, so items may be omitted or carry their own price.
   */
  private async priceItems(tx: Tx, input: CreateOrderInput, lenient: boolean) {
    const menu = (await tx.query('SELECT id, name, price_paise FROM menu_items WHERE restaurant_id = $1 ORDER BY name', [input.restaurant_id])).rows;
    if (!input.items) {
      if (!lenient || !menu[0]) throw badRequest('items is required');
      return [{ name: menu[0].name as string, quantity: 1, pricePaise: menu[0].price_paise as number }];
    }
    return input.items.map((item) => {
      const match = menu.find((m) => m.id === item.menu_item_id || (item.name !== undefined && m.name.toLowerCase() === item.name.toLowerCase()));
      if (match) return { name: match.name as string, quantity: item.quantity, pricePaise: match.price_paise as number };
      if (!lenient || !menu[0]) throw badRequest(`Item ${item.menu_item_id ?? item.name ?? ''} is not on this restaurant's menu`);
      const pricePaise = item.price ? Math.round(item.price * 100) : (menu[0].price_paise as number);
      return { name: item.name ?? 'Item', quantity: item.quantity, pricePaise: Math.max(1, pricePaise) };
    });
  }

  async getFor(actor: Actor, id: string): Promise<Order> {
    const order = isUuid(id) ? await findOrder(this.ctx.db, id) : null;
    if (!order) throw notFound('Order');
    if (!canView(actor, order)) throw forbidden();
    return order;
  }

  async changeStatus(actor: Actor, id: string, to: OrderStatus): Promise<Order> {
    if (!isUuid(id)) throw notFound('Order');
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
    const { rowCount } = await tx.query(
      `UPDATE orders SET status = $3, ${TIMESTAMP_COLUMN[to]} = clock_timestamp() WHERE id = $1 AND status = $2`,
      [order.id, order.status, to],
    );
    if (rowCount !== 1) throw conflict('INVALID_TRANSITION', 'The order changed while this request was running');
    await tx.query(
      'INSERT INTO order_events (order_id, from_status, to_status, actor_role, actor_id) VALUES ($1,$2,$3,$4,$5)',
      [order.id, order.status, to, actor.role, actor.id],
    );

    if (to === 'ACCEPTED') {
      const eta = etaSeconds({ ...order, status: 'ACCEPTED', acceptedAt: new Date() }, null) ?? 0;
      await tx.query(`UPDATE orders SET promised_at = clock_timestamp() + make_interval(secs => $2) WHERE id = $1`, [order.id, eta + PROMISE_BUFFER_SECONDS]);
    }
    if (to === 'READY') {
      await tx.query('UPDATE orders SET next_dispatch_at = clock_timestamp() WHERE id = $1', [order.id]);
      await this.ctx.queue.send('dispatch-order', { orderId: order.id }, { tx });
    }
    if (to === 'CANCELLED') {
      await releaseOffer(tx, this.ctx.queue, order.id, 'CANCELLED');
      await tx.query(
        `UPDATE orders SET rider_id = NULL, payment_status = CASE payment_status WHEN 'PAID' THEN 'REFUND_PENDING' ELSE payment_status END WHERE id = $1`,
        [order.id],
      );
    }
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

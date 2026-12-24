import type { Queryable } from '../../lib/db.js';
import type { Point } from '../../lib/geo.js';
import { toRupees } from '../../lib/money.js';
import { isUuid } from '../../lib/schemas.js';
import type { OrderStatus } from './state-machine.js';

export type DispatchStatus = 'NOT_STARTED' | 'SEARCHING' | 'OFFERED' | 'ASSIGNED';

export interface Order {
  id: string;
  customerId: string;
  restaurantId: string;
  riderId: string | null;
  status: OrderStatus;
  paymentStatus: 'PENDING' | 'PAID' | 'REFUND_PENDING';
  dispatchStatus: DispatchStatus;
  totalPaise: number;
  pickup: Point;
  drop: Point;
  prepMinutes: number;
  batchedWith: string | null;
  dispatchAttempts: number;
  /** Other active orders this rider took on earlier; each adds a stop before this one. */
  stopsBefore: number;
  promisedAt: Date | null;
  createdAt: Date;
  acceptedAt: Date | null;
  readyAt: Date | null;
  assignedAt: Date | null;
  pickedUpAt: Date | null;
  deliveredAt: Date | null;
  cancelledAt: Date | null;
}

export interface OrderItem {
  name: string;
  quantity: number;
  price: number;
}

const SELECT = `
  SELECT o.*, r.lat AS pickup_lat, r.lng AS pickup_lng,
    EXISTS (SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.status = 'PENDING') AS has_offer,
    (SELECT count(*)::int FROM orders p
      WHERE p.rider_id = o.rider_id AND p.id <> o.id AND p.status IN ('READY','PICKED_UP')
        AND p.assigned_at < o.assigned_at) AS stops_before
  FROM orders o JOIN restaurants r ON r.id = o.restaurant_id`;

function toOrder(row: any): Order {
  let dispatchStatus: DispatchStatus = 'NOT_STARTED';
  if (row.rider_id) dispatchStatus = 'ASSIGNED';
  else if (row.status === 'READY') dispatchStatus = row.has_offer ? 'OFFERED' : 'SEARCHING';
  return {
    id: row.id,
    customerId: row.customer_id,
    restaurantId: row.restaurant_id,
    riderId: row.rider_id,
    status: row.status,
    paymentStatus: row.payment_status,
    dispatchStatus,
    totalPaise: row.total_paise,
    pickup: { lat: row.pickup_lat, lng: row.pickup_lng },
    drop: { lat: row.drop_lat, lng: row.drop_lng },
    prepMinutes: row.prep_minutes,
    batchedWith: row.batched_with,
    dispatchAttempts: row.dispatch_attempts,
    stopsBefore: row.stops_before,
    promisedAt: row.promised_at,
    createdAt: row.created_at,
    acceptedAt: row.accepted_at,
    readyAt: row.ready_at,
    assignedAt: row.assigned_at,
    pickedUpAt: row.picked_up_at,
    deliveredAt: row.delivered_at,
    cancelledAt: row.cancelled_at,
  };
}

/** Null when there is no such order, including when the id is not a UUID at all. */
export async function findOrder(q: Queryable, id: string): Promise<Order | null> {
  if (!isUuid(id)) return null;
  const { rows } = await q.query(`${SELECT} WHERE o.id = $1`, [id]);
  return rows[0] ? toOrder(rows[0]) : null;
}

/**
 * Row lock on the order. Every transaction takes locks in this order: order, offer, rider.
 * False when there is no such order.
 */
export async function lockOrderRow(tx: Queryable, id: string): Promise<boolean> {
  if (!isUuid(id)) return false;
  const { rowCount } = await tx.query('SELECT 1 FROM orders WHERE id = $1 FOR UPDATE', [id]);
  return rowCount === 1;
}

/** Locks the order, then reads it. */
export async function lockOrder(tx: Queryable, id: string): Promise<Order | null> {
  // Two statements on purpose. A SELECT ... FOR UPDATE that waited would still judge the offers
  // subquery by the snapshot it took before waiting. The second statement gets a fresh one.
  return (await lockOrderRow(tx, id)) ? findOrder(tx, id) : null;
}

export async function listOrders(q: Queryable, where: string, params: unknown[]): Promise<Order[]> {
  const { rows } = await q.query(`${SELECT} WHERE ${where}`, params);
  return rows.map(toOrder);
}

export async function findItems(q: Queryable, orderId: string): Promise<OrderItem[]> {
  const { rows } = await q.query('SELECT name, quantity, price_paise FROM order_items WHERE order_id = $1 ORDER BY line', [orderId]);
  return rows.map((r) => ({ name: r.name, quantity: r.quantity, price: toRupees(r.price_paise) }));
}

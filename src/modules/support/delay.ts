import type { Ctx } from '../../context.js';
import type { Order } from '../orders/repository.js';
import type { RiderPosition } from '../riders/location-store.js';
import { etaSeconds } from '../tracking/eta.js';

export type DelayReason =
  | 'NOT_LATE' | 'PAYMENT_PENDING' | 'RESTAURANT_SLOW' | 'NO_RIDER_AVAILABLE' | 'RIDERS_DECLINED'
  | 'RIDER_OFFLINE' | 'RIDER_SLOW_TO_PICKUP' | 'SLOW_TRANSIT';

export interface DelayReport {
  late: boolean;
  reason: DelayReason;
  /** Minutes past the promised time, now or projected. */
  minutesLate: number;
  /** Minutes spent in each stage so far. */
  stages: { preparing: number; finding_rider: number; to_restaurant: number; to_customer: number };
}

const minutes = (from: Date | null, to: Date | null, now: number) =>
  from ? Math.max(0, ((to?.getTime() ?? now) - from.getTime()) / 60_000) : 0;

/** How long each stage should take before it counts as the cause. */
const EXPECTED = { finding_rider: 2, to_restaurant: 10 };

/** Rule based on recorded timestamps, so the same order always gets the same reason. */
export function classifyDelay(order: Order, rider: RiderPosition | null, riderOnline: boolean, declinedOffers: number, now = Date.now()): DelayReport {
  const end = order.deliveredAt ?? order.cancelledAt;
  const stages = {
    preparing: minutes(order.acceptedAt, order.readyAt ?? end, now),
    finding_rider: minutes(order.readyAt, order.assignedAt ?? end, now),
    to_restaurant: minutes(order.assignedAt, order.pickedUpAt ?? end, now),
    to_customer: minutes(order.pickedUpAt, order.deliveredAt, now),
  };
  const report = (late: boolean, reason: DelayReason, minutesLate = 0): DelayReport => ({ late, reason, minutesLate: Math.round(minutesLate), stages });

  if (order.status === 'CANCELLED') return report(false, 'NOT_LATE');
  if (order.status === 'PLACED') {
    const waiting = minutes(order.createdAt, null, now) > 5;
    return report(waiting, waiting ? 'PAYMENT_PENDING' : 'NOT_LATE');
  }
  const finish = order.deliveredAt?.getTime() ?? now + (etaSeconds(order, rider, now) ?? 0) * 1000;
  const over = order.promisedAt ? (finish - order.promisedAt.getTime()) / 60_000 : 0;
  if (over <= 0) return report(false, 'NOT_LATE');

  const carrying = order.status === 'PICKED_UP' || (order.status === 'READY' && order.riderId !== null);
  if (carrying && !riderOnline) return report(true, 'RIDER_OFFLINE', over);

  // Whichever stage overran the most is the reason.
  const overrun: [DelayReason, number][] = [
    ['RESTAURANT_SLOW', stages.preparing - order.prepMinutes],
    [declinedOffers > 0 ? 'RIDERS_DECLINED' : 'NO_RIDER_AVAILABLE', stages.finding_rider - EXPECTED.finding_rider],
    ['RIDER_SLOW_TO_PICKUP', stages.to_restaurant - EXPECTED.to_restaurant],
  ];
  overrun.sort((a, b) => b[1] - a[1]);
  const [reason, by] = overrun[0]!;
  return report(true, by > 0 ? reason : 'SLOW_TRANSIT', over);
}

export async function delayReports(ctx: Ctx, orders: Order[]): Promise<Map<string, DelayReport>> {
  const riders = await ctx.locations.positions([...new Set(orders.flatMap((o) => (o.riderId ? [o.riderId] : [])))]);
  const { rows } = await ctx.db.query(
    `SELECT order_id, count(*)::int AS n FROM offers WHERE order_id = ANY($1) AND status IN ('EXPIRED','REJECTED') GROUP BY order_id`,
    [orders.map((o) => o.id)],
  );
  const declined = new Map(rows.map((r) => [r.order_id as string, r.n as number]));
  return new Map(orders.map((o) => {
    const rider = (o.riderId && riders.get(o.riderId)) || null;
    return [o.id, classifyDelay(o, rider, ctx.locations.isOnline(rider), declined.get(o.id) ?? 0)];
  }));
}

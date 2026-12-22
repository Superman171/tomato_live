import { distanceMeters, type Point } from '../../lib/geo.js';
import type { Order } from '../orders/repository.js';
import type { RiderPosition } from '../riders/location-store.js';

const ROAD_FACTOR = 1.35;
const DEFAULT_KMH = 22;
const MIN_KMH = 12;
const MAX_KMH = 35;
const PICKUP_SECONDS = 90;
const HANDOVER_SECONDS = 60;
const EXTRA_STOP_SECONDS = 240;
/** Assumed wait plus ride to the restaurant while no rider is assigned. */
const UNASSIGNED_SECONDS = 420;

function travelSeconds(a: Point, b: Point, kmh: number): number {
  return ((distanceMeters(a, b) * ROAD_FACTOR) / 1000 / kmh) * 3600;
}

/** Seconds until delivery, or null when the order is cancelled. Zero once delivered. */
export function etaSeconds(order: Order, rider: RiderPosition | null, now = Date.now()): number | null {
  if (order.status === 'CANCELLED') return null;
  if (order.status === 'DELIVERED') return 0;

  const kmh = rider && rider.speed > 0 ? Math.min(MAX_KMH, Math.max(MIN_KMH, rider.speed)) : DEFAULT_KMH;
  const stops = order.stopsBefore * EXTRA_STOP_SECONDS;

  if (order.status === 'PICKED_UP') {
    return Math.round(travelSeconds(rider ?? order.pickup, order.drop, kmh) + stops + HANDOVER_SECONDS);
  }

  const lastLeg = travelSeconds(order.pickup, order.drop, kmh) + HANDOVER_SECONDS;
  if (order.riderId) {
    const toRestaurant = rider ? travelSeconds(rider, order.pickup, kmh) : UNASSIGNED_SECONDS;
    return Math.round(toRestaurant + PICKUP_SECONDS + stops + lastLeg);
  }

  const prepEndsAt = (order.acceptedAt?.getTime() ?? now) + order.prepMinutes * 60_000;
  const prep = order.status === 'READY' ? 0 : Math.max(0, (prepEndsAt - now) / 1000);
  return Math.round(prep + UNASSIGNED_SECONDS + PICKUP_SECONDS + lastLeg);
}

import type { Ctx } from '../../context.js';
import { distanceMeters } from '../../lib/geo.js';
import type { Order } from '../orders/repository.js';
import type { NearbyRider } from '../riders/location-store.js';

/** A rider who let an offer lapse may see the same order again after this long, if nobody fresh is left. */
const REOFFER_AFTER_SECONDS = 20;
/** A batching rider may be this much farther than the nearest rider, no more. */
const BATCH_EXTRA_M = 300;
const BATCH_DROP_M = 2_000;

export interface Candidate extends NearbyRider {
  /** Another order from the same restaurant that this rider can take on the same route. */
  batchWith: string | null;
}

/** Free online riders in the order they should be asked. */
export async function findCandidates(ctx: Ctx, order: Order, radiusM: number): Promise<Candidate[]> {
  let nearby: NearbyRider[] = [];
  let free: { id: string; declined: number; cooling: boolean; batch_with: string | null }[] = [];
  // Most searches end within the nearest 50. Look further only when all of them are busy.
  for (const count of [50, 500, 5_000]) {
    nearby = await ctx.locations.nearby(order.pickup, radiusM, count);
    if (nearby.length === 0) return [];
    free = await freeAmong(ctx, order, nearby.map((r) => r.id));
    if (free.length > 0 || nearby.length < count * 0.5) break;
  }
  const info = new Map(free.map((f) => [f.id, f]));
  const ranked = nearby
    .flatMap((r) => {
      const f = info.get(r.id);
      return f && !f.cooling ? [{ ...r, declined: f.declined, batchWith: f.batch_with }] : [];
    })
    // Stable sort: distance order is kept inside each group.
    .sort((a, b) => a.declined - b.declined || Number(b.pinged) - Number(a.pinged));

  const nearest = ranked[0];
  if (!nearest) return [];
  const batch = ranked.findIndex(
    (r) => r.batchWith && r.declined === nearest.declined && r.pinged === nearest.pinged && r.distanceM <= nearest.distanceM + BATCH_EXTRA_M,
  );
  if (batch > 0) ranked.unshift(...ranked.splice(batch, 1));
  return ranked;
}

async function freeAmong(ctx: Ctx, order: Order, riderIds: string[]) {
  const { rows } = await ctx.db.query(
    `SELECT r.id, r.load, coalesce(d.n, 0)::int AS declined,
            coalesce(d.last > clock_timestamp() - make_interval(secs => $3), false) AS cooling
     FROM riders r
     LEFT JOIN (SELECT rider_id, count(*) AS n, max(closed_at) AS last FROM offers
                WHERE order_id = $2 AND status IN ('EXPIRED','REJECTED','CANCELLED') GROUP BY rider_id) d ON d.rider_id = r.id
     WHERE r.id = ANY($1) AND r.load < r.capacity`,
    [riderIds, order.id, REOFFER_AFTER_SECONDS],
  );
  // A rider about to collect from the same restaurant, dropping close by, can take both on one route.
  // A rider with no load is collecting nothing, so when all are idle there is nothing to look up.
  const loaded = rows.filter((r) => r.load > 0).map((r) => r.id);
  const mates = (loaded.length === 0 ? [] : (await ctx.db.query(
    `SELECT id, rider_id, drop_lat, drop_lng FROM orders
     WHERE rider_id = ANY($1) AND status = 'READY' AND restaurant_id = $2`,
    [loaded, order.restaurantId],
  )).rows).filter((m) => distanceMeters({ lat: m.drop_lat, lng: m.drop_lng }, order.drop) <= BATCH_DROP_M);
  const mateOf = new Map(mates.map((m) => [m.rider_id as string, m.id as string]));
  return rows.map((r) => ({ id: r.id as string, declined: r.declined as number, cooling: r.cooling as boolean, batch_with: mateOf.get(r.id) ?? null }));
}

import type { Ctx } from '../../context.js';
import { withTx } from '../../lib/db.js';
import { distanceMeters } from '../../lib/geo.js';
import { findOrder, lockOrder, type Order } from '../orders/repository.js';
import type { NearbyRider } from '../riders/location-store.js';
import type { OfferService } from './offers.js';
import type { SurgeMap } from './surge.js';

/** The search widens with each failed attempt; an area in surge starts at the widest. */
const RADII_M = [3_000, 5_000, 8_000];
const SURGE_RADIUS_M = 12_000;
/** A rider who let an offer lapse may see the same order again after this long, if nobody fresh is left. */
const REOFFER_AFTER_SECONDS = 20;
/** A batching rider may be this much farther than the nearest rider, no more. */
const BATCH_EXTRA_M = 300;
const BATCH_DROP_M = 2_000;
const RETRY_SECONDS = [2, 2, 3, 5, 5, 10, 15];
/** After this long without a rider, retry rarely. A rider appearing nearby still triggers a retry at once. */
const STALE_AFTER_MS = 30 * 60_000;
const STALE_RETRY_SECONDS = 120;

interface Candidate extends NearbyRider {
  batchWith: string | null;
}

export class Dispatcher {
  private timers: NodeJS.Timeout[] = [];

  constructor(
    private readonly ctx: Ctx,
    private readonly offers: OfferService,
    private readonly surge: SurgeMap,
  ) {}

  /** Offers one waiting order to the best rider. Any number of these may run at once for any orders. */
  async dispatch(orderId: string): Promise<boolean> {
    const order = await findOrder(this.ctx.db, orderId);
    if (!order || order.dispatchStatus !== 'SEARCHING') return false;

    const surging = this.surge.isSurging(order.pickup);
    const radius = surging ? SURGE_RADIUS_M : RADII_M[Math.min(order.dispatchAttempts, RADII_M.length - 1)]!;
    for (const candidate of await this.candidates(order, radius)) {
      const result = await this.offer(orderId, candidate);
      if (result === 'offered') {
        this.ctx.events.orderChanged(orderId);
        return true;
      }
      if (result === 'order-taken') return false;
    }
    const stale = order.readyAt !== null && Date.now() - order.readyAt.getTime() > STALE_AFTER_MS;
    const retry = stale ? STALE_RETRY_SECONDS : RETRY_SECONDS[Math.min(order.dispatchAttempts, RETRY_SECONDS.length - 1)]!;
    await this.ctx.db.query(
      `UPDATE orders SET dispatch_attempts = dispatch_attempts + 1, next_dispatch_at = clock_timestamp() + make_interval(secs => $2)
       WHERE id = $1 AND status = 'READY' AND rider_id IS NULL`,
      [orderId, retry],
    );
    return false;
  }

  /** Free online riders in the order they should be asked. */
  private async candidates(order: Order, radiusM: number): Promise<Candidate[]> {
    let nearby: NearbyRider[] = [];
    let free: { id: string; declined: number; cooling: boolean; batch_with: string | null }[] = [];
    // Most searches end within the nearest 50. Look further only when all of them are busy.
    for (const count of [50, 500, 5_000]) {
      nearby = await this.ctx.locations.nearby(order.pickup, radiusM, count);
      if (nearby.length === 0) return [];
      free = await this.freeAmong(order, nearby.map((r) => r.id));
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

  private async freeAmong(order: Order, riderIds: string[]) {
    const { rows } = await this.ctx.db.query(
      `SELECT r.id, coalesce(d.n, 0)::int AS declined,
              coalesce(d.last > clock_timestamp() - make_interval(secs => $3), false) AS cooling
       FROM riders r
       LEFT JOIN (SELECT rider_id, count(*) AS n, max(closed_at) AS last FROM offers
                  WHERE order_id = $2 AND status IN ('EXPIRED','REJECTED','CANCELLED') GROUP BY rider_id) d ON d.rider_id = r.id
       WHERE r.id = ANY($1) AND r.load < r.capacity`,
      [riderIds, order.id, REOFFER_AFTER_SECONDS],
    );
    // A rider about to collect from the same restaurant, dropping close by, can take both on one route.
    const mates = (await this.ctx.db.query(
      `SELECT id, rider_id, drop_lat, drop_lng FROM orders
       WHERE rider_id = ANY($1) AND status = 'READY' AND restaurant_id = $2`,
      [rows.map((r) => r.id), order.restaurantId],
    )).rows.filter((m) => distanceMeters({ lat: m.drop_lat, lng: m.drop_lng }, order.drop) <= BATCH_DROP_M);
    const mateOf = new Map(mates.map((m) => [m.rider_id as string, m.id as string]));
    return rows.map((r) => ({ id: r.id as string, declined: r.declined as number, cooling: r.cooling as boolean, batch_with: mateOf.get(r.id) ?? null }));
  }

  /**
   * The only place an offer is created. The order lock serialises workers on one order, the
   * conditional update serialises them on one rider, and the unique index and CHECK back both up.
   */
  private async offer(orderId: string, rider: Candidate): Promise<'offered' | 'rider-full' | 'order-taken'> {
    const ttl = this.ctx.config.OFFER_TTL_SECONDS;
    return withTx(this.ctx.db, async (tx) => {
      const order = await lockOrder(tx, orderId);
      if (order?.dispatchStatus !== 'SEARCHING') return 'order-taken';
      const slot = await tx.query('UPDATE riders SET load = load + 1 WHERE id = $1 AND load < capacity', [rider.id]);
      if (slot.rowCount !== 1) return 'rider-full';
      const { rows } = await tx.query(
        `INSERT INTO offers (order_id, rider_id, distance_m, expires_at)
         VALUES ($1, $2, $3, clock_timestamp() + make_interval(secs => $4)) RETURNING id`,
        [orderId, rider.id, Math.round(rider.distanceM), ttl],
      );
      await tx.query('UPDATE orders SET batched_with = $2 WHERE id = $1', [orderId, rider.batchWith]);
      await this.ctx.queue.send('expire-offer', { offerId: rows[0].id }, { tx, delaySeconds: Math.ceil(ttl) });
      return 'offered';
    });
  }

  /** A slot opened up near some waiting orders: retry the oldest of them now instead of at their next turn. */
  async riderAvailable(riderId: string): Promise<void> {
    const at = await this.ctx.locations.position(riderId);
    if (!at) return;
    const reach = RADII_M.at(-1)!;
    const latSpan = reach / 111_320;
    const { rows } = await this.ctx.db.query(
      `SELECT o.id, r.lat, r.lng FROM orders o JOIN restaurants r ON r.id = o.restaurant_id
       WHERE o.status = 'READY' AND o.rider_id IS NULL
         AND r.lat BETWEEN $1::float8 - $3::float8 AND $1::float8 + $3::float8
         AND r.lng BETWEEN $2::float8 - $4::float8 AND $2::float8 + $4::float8
         AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.status = 'PENDING')
       ORDER BY o.ready_at LIMIT 20`,
      [at.lat, at.lng, latSpan, latSpan / Math.max(0.05, Math.cos((at.lat * Math.PI) / 180))],
    );
    const near = rows.filter((o) => distanceMeters(at, { lat: o.lat, lng: o.lng }) <= reach).slice(0, 3);
    for (const o of near) await this.dispatch(o.id);
  }

  /**
   * Safety net: recovers anything a lost job, crash or Redis restart left behind. New orders
   * first, then the longest overdue: old orders that nobody can reach must not hold back new ones.
   */
  async sweep(): Promise<void> {
    const expired = await this.ctx.db.query(
      `SELECT id FROM offers WHERE status = 'PENDING' AND expires_at <= clock_timestamp() ORDER BY expires_at LIMIT 100`,
    );
    for (const { id } of expired.rows) await this.offers.expire(id);
    await this.surge.refresh();
    // Every dispatch either makes an offer or moves next_dispatch_at on, so the backlog drains.
    for (let batch = 0; batch < 10; batch++) {
      const { rows } = await this.ctx.db.query(
        `SELECT id FROM orders o WHERE status = 'READY' AND rider_id IS NULL AND next_dispatch_at <= clock_timestamp()
           AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.status = 'PENDING')
         ORDER BY dispatch_attempts > 0, next_dispatch_at LIMIT 50`,
      );
      for (const { id } of rows) await this.dispatch(id);
      if (rows.length < 50) break;
    }
  }

  start(): void {
    this.every(2_000, () => this.sweep());
    this.every(5_000, async () => {
      const gone = await this.ctx.locations.sweepOffline();
      if (gone.length > 0) this.ctx.log.info({ riders: gone.length }, 'riders went offline');
    });
  }

  /** Runs never overlap: a slow pass simply delays the next one. */
  private every(ms: number, task: () => Promise<void>): void {
    let busy = false;
    this.timers.push(setInterval(async () => {
      if (busy) return;
      busy = true;
      await task().catch((err) => this.ctx.log.error({ err }, 'background task failed'));
      busy = false;
    }, ms));
  }

  stop(): void {
    this.timers.forEach(clearInterval);
  }
}

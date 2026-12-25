import type { Ctx } from '../../context.js';
import { withTx } from '../../lib/db.js';
import { distanceMeters } from '../../lib/geo.js';
import { findOrder, lockOrder } from '../orders/repository.js';
import { findCandidates, type Candidate } from './candidates.js';
import type { OfferService } from './offers.js';
import type { SurgeMap } from './surge.js';

/** The search widens with each failed attempt; an area in surge starts at the widest. */
const RADII_M = [3_000, 5_000, 8_000];
const SURGE_RADIUS_M = 12_000;
const RETRY_SECONDS = [2, 2, 3, 5, 5, 10, 15];
/** After this long without a rider, retry less and less. A rider appearing nearby still triggers a retry at once. */
const STALE_AFTER_SECONDS = 30 * 60;
const SWEEP_MS = 2_000;

/** Waiting longer means waiting longer again: 2 minutes after half an hour, 96 minutes after a day. */
function retrySeconds(attempts: number, waitedSeconds: number): number {
  if (waitedSeconds > STALE_AFTER_SECONDS) return waitedSeconds / 15;
  return RETRY_SECONDS[Math.min(attempts, RETRY_SECONDS.length - 1)]!;
}

export class Dispatcher {
  private timers: NodeJS.Timeout[] = [];
  private readonly running = new Set<Promise<void>>();
  /** True while an order needs a rider or an offer is open. Otherwise sweeps slow to the idle rate. */
  private busy = true;
  private lastSweep = 0;

  constructor(
    private readonly ctx: Ctx,
    private readonly offers: OfferService,
    private readonly surge: SurgeMap,
  ) {}

  /** Offers one waiting order to the best rider. Any number of these may run at once for any orders. */
  async dispatch(orderId: string): Promise<boolean> {
    const order = await findOrder(this.ctx.db, orderId);
    if (!order || order.dispatchStatus !== 'SEARCHING') return false;
    const waitedSeconds = (Date.now() - (order.readyAt?.getTime() ?? Date.now())) / 1000;
    if (waitedSeconds <= STALE_AFTER_SECONDS) this.busy = true;

    const surging = this.surge.isSurging(order.pickup);
    const radius = surging ? SURGE_RADIUS_M : RADII_M[Math.min(order.dispatchAttempts, RADII_M.length - 1)]!;
    for (const candidate of await findCandidates(this.ctx, order, radius)) {
      const result = await this.offer(orderId, candidate);
      if (result === 'offered') {
        this.busy = true;
        this.ctx.events.orderChanged(orderId);
        setTimeout(() => this.ctx.queue.wake('expire-offer'), Math.ceil(this.ctx.config.OFFER_TTL_SECONDS) * 1000 + 100).unref();
        return true;
      }
      if (result === 'order-taken') return false;
    }
    await this.ctx.db.query(
      `UPDATE orders SET dispatch_attempts = dispatch_attempts + 1, next_dispatch_at = clock_timestamp() + make_interval(secs => $2)
       WHERE id = $1 AND status = 'READY' AND rider_id IS NULL`,
      [orderId, retrySeconds(order.dispatchAttempts, waitedSeconds)],
    );
    return false;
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
      // Reserves the slot and makes the offer in one statement. No free slot means no offer row.
      const { rows } = await tx.query(
        `WITH slot AS (UPDATE riders SET load = load + 1 WHERE id = $2 AND load < capacity RETURNING id)
         INSERT INTO offers (order_id, rider_id, distance_m, expires_at)
         SELECT $1, slot.id, $3, clock_timestamp() + make_interval(secs => $4) FROM slot RETURNING id`,
        [orderId, rider.id, Math.round(rider.distanceM), ttl],
      );
      if (!rows[0]) return 'rider-full';
      if (order.batchedWith !== rider.batchWith) {
        await tx.query('UPDATE orders SET batched_with = $2 WHERE id = $1', [orderId, rider.batchWith]);
      }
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

  /** Is there anything the next sweep could be needed for? Orders waiting very long do not count. */
  private async hasOpenWork(): Promise<boolean> {
    const { rows } = await this.ctx.db.query(
      `SELECT EXISTS (SELECT 1 FROM offers WHERE status = 'PENDING')
           OR EXISTS (SELECT 1 FROM orders WHERE status = 'READY' AND rider_id IS NULL
                      AND ready_at > now() - make_interval(secs => $1)) AS open`,
      [STALE_AFTER_SECONDS],
    );
    return rows[0].open;
  }

  private async sweepIfDue(): Promise<void> {
    if (!this.busy && Date.now() - this.lastSweep < this.ctx.config.IDLE_POLL_SECONDS * 1000) return;
    // Cleared first, so work that arrives during the sweep keeps the next one prompt.
    this.busy = false;
    this.lastSweep = Date.now();
    try {
      await this.sweep();
      if (await this.hasOpenWork()) this.busy = true;
    } catch (err) {
      this.busy = true;
      throw err;
    }
  }

  start(): void {
    this.every(SWEEP_MS, () => this.sweepIfDue());
    this.every(5_000, async () => {
      const gone = await this.ctx.locations.sweepOffline();
      if (gone.length > 0) this.ctx.log.info({ riders: gone.length }, 'riders went offline');
    });
  }

  /** Runs never overlap: a slow pass simply delays the next one. */
  private every(ms: number, task: () => Promise<void>): void {
    let current: Promise<void> | null = null;
    this.timers.push(setInterval(() => {
      if (current) return;
      const run = task()
        .catch((err) => this.ctx.log.error({ err }, 'background task failed'))
        .finally(() => {
          this.running.delete(run);
          current = null;
        });
      current = run;
      this.running.add(run);
    }, ms));
  }

  /** Waits for a pass that is under way, because it still needs the database and Redis. */
  async stop(): Promise<void> {
    this.timers.forEach(clearInterval);
    await Promise.all(this.running);
  }
}

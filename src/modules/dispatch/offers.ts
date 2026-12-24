import type { Ctx } from '../../context.js';
import { withTx, type Tx } from '../../lib/db.js';
import { conflict, forbidden, notFound } from '../../lib/errors.js';
import type { Queue } from '../../lib/queue.js';
import { isUuid } from '../../lib/schemas.js';
import { lockOrder, lockOrderRow } from '../orders/repository.js';

type Closed = 'EXPIRED' | 'REJECTED' | 'CANCELLED';

/** Closes an order's live offer, if any, and gives the rider their slot back. The order must be locked. */
export async function releaseOffer(tx: Tx, queue: Queue, orderId: string, as: Closed): Promise<string | null> {
  const { rows } = await tx.query(
    `UPDATE offers SET status = $2, closed_at = clock_timestamp()
     WHERE order_id = $1 AND status IN ('PENDING','ACCEPTED') RETURNING rider_id`,
    [orderId, as],
  );
  if (!rows[0]) return null;
  await tx.query('UPDATE riders SET load = load - 1 WHERE id = $1', [rows[0].rider_id]);
  await queue.send('rider-available', { riderId: rows[0].rider_id }, { tx });
  return rows[0].rider_id;
}

interface OfferRow {
  id: string;
  order_id: string;
  rider_id: string;
  status: string;
  live: boolean;
}

export class OfferService {
  constructor(private readonly ctx: Ctx) {}

  async listLive(riderId: string): Promise<{ offer_id: string; order_id: string }[]> {
    const { rows } = await this.ctx.db.query(
      `SELECT id AS offer_id, order_id FROM offers
       WHERE rider_id = $1 AND status = 'PENDING' AND expires_at > clock_timestamp() ORDER BY created_at`,
      [riderId],
    );
    return rows;
  }

  /**
   * The slot was reserved when the offer was made, so accepting never touches the rider's load.
   * The deadline uses clock_timestamp(): now() is frozen at transaction start and would let an
   * accept that waited for the lock slip past it.
   */
  async accept(riderId: string, offerId: string): Promise<{ offer_id: string; order_id: string; rider_id: string; status: 'ACCEPTED' }> {
    const orderId = await this.orderOf(offerId);
    await withTx(this.ctx.db, async (tx) => {
      await lockOrderRow(tx, orderId);
      const offer = await this.ownOffer(tx, riderId, offerId);
      if (offer.status === 'ACCEPTED') return;
      if (offer.status !== 'PENDING') throw this.closed(offer.status);
      if (!offer.live) throw this.closed('EXPIRED');
      await tx.query(`UPDATE offers SET status = 'ACCEPTED', closed_at = clock_timestamp() WHERE id = $1`, [offerId]);
      const { rowCount } = await tx.query(
        `UPDATE orders SET rider_id = $2, assigned_at = clock_timestamp(), next_dispatch_at = NULL
         WHERE id = $1 AND status = 'READY' AND rider_id IS NULL`,
        [orderId, riderId],
      );
      if (rowCount !== 1) throw conflict('ORDER_UNAVAILABLE', 'The order can no longer be assigned');
    });
    this.ctx.events.orderChanged(orderId);
    return { offer_id: offerId, order_id: orderId, rider_id: riderId, status: 'ACCEPTED' };
  }

  async reject(riderId: string, offerId: string): Promise<void> {
    const orderId = await this.orderOf(offerId);
    await this.close(orderId, async (tx) => {
      const offer = await this.ownOffer(tx, riderId, offerId);
      if (offer.status === 'REJECTED') return null;
      if (offer.status !== 'PENDING') throw this.closed(offer.status);
      return offer.live ? 'REJECTED' : 'EXPIRED';
    });
  }

  /** Safe to run late, early, twice, or alongside an accept: whichever takes the order lock first wins. */
  async expire(offerId: string): Promise<void> {
    // Most offers are accepted long before this runs, so look before taking the lock.
    const due = await this.ctx.db.query(
      `SELECT order_id FROM offers WHERE id = $1 AND status = 'PENDING' AND expires_at <= clock_timestamp()`, [offerId],
    );
    if (!due.rows[0]) return;
    await this.close(due.rows[0].order_id, async (tx) => {
      const { rows } = await tx.query(
        `SELECT 1 FROM offers WHERE id = $1 AND status = 'PENDING' AND expires_at <= clock_timestamp()`, [offerId],
      );
      return rows[0] ? 'EXPIRED' : null;
    });
  }

  /** Takes an accepted order off its rider before pickup, and starts dispatching it from scratch. */
  async releaseOrder(orderId: string): Promise<void> {
    await withTx(this.ctx.db, async (tx) => {
      const order = await lockOrder(tx, orderId);
      if (!order) throw notFound('Order');
      if (order.status !== 'READY' || !order.riderId) {
        throw conflict('NOT_RELEASABLE', 'Only an assigned order that has not been picked up can be released');
      }
      await tx.query(
        `UPDATE orders SET rider_id = NULL, assigned_at = NULL, batched_with = NULL, dispatch_attempts = 0, next_dispatch_at = clock_timestamp()
         WHERE id = $1`,
        [orderId],
      );
      await releaseOffer(tx, this.ctx.queue, orderId, 'CANCELLED');
      await this.ctx.queue.send('dispatch-order', { orderId }, { tx });
    });
    this.afterRelease(orderId);
  }

  private async close(orderId: string, decide: (tx: Tx) => Promise<Closed | null>): Promise<void> {
    const closed = await withTx(this.ctx.db, async (tx) => {
      await lockOrderRow(tx, orderId);
      const as = await decide(tx);
      if (!as) return false;
      await releaseOffer(tx, this.ctx.queue, orderId, as);
      await tx.query('UPDATE orders SET next_dispatch_at = clock_timestamp() WHERE id = $1', [orderId]);
      await this.ctx.queue.send('dispatch-order', { orderId }, { tx });
      return true;
    });
    if (closed) this.afterRelease(orderId);
  }

  /** Call once committed: the order needs a rider again, and a rider has a slot again. */
  private afterRelease(orderId: string): void {
    this.ctx.queue.wake('dispatch-order');
    this.ctx.queue.wake('rider-available');
    this.ctx.events.orderChanged(orderId);
  }

  private async orderOf(offerId: string): Promise<string> {
    const { rows } = isUuid(offerId) ? await this.ctx.db.query('SELECT order_id FROM offers WHERE id = $1', [offerId]) : { rows: [] };
    if (!rows[0]) throw notFound('Offer');
    return rows[0].order_id;
  }

  private async ownOffer(tx: Tx, riderId: string, offerId: string): Promise<OfferRow> {
    const { rows } = await tx.query('SELECT *, expires_at > clock_timestamp() AS live FROM offers WHERE id = $1', [offerId]);
    const offer = rows[0] as OfferRow;
    if (offer.rider_id !== riderId) throw forbidden('This offer was made to another rider');
    return offer;
  }

  private closed(status: string) {
    if (status === 'EXPIRED') return conflict('OFFER_EXPIRED', 'This offer has expired and moved to another rider');
    return conflict('OFFER_CLOSED', `This offer is ${status.toLowerCase()}`);
  }
}

import { z } from 'zod';
import type { App } from '../../app.js';
import type { Ctx } from '../../context.js';
import { withTx } from '../../lib/db.js';
import { conflict, notFound } from '../../lib/errors.js';
import { errorResponses, isUuid, point } from '../../lib/schemas.js';
import { requireRole } from '../auth/auth.js';
import { releaseOffer } from '../dispatch/offers.js';
import type { SurgeMap } from '../dispatch/surge.js';
import { listOrders, lockOrder } from '../orders/repository.js';
import { delayReports } from '../support/delay.js';

export function opsRoutes(app: App, ctx: Ctx, surge: SurgeMap): void {
  const admin = requireRole('admin');
  const security = [{ bearer: [] }];

  app.get('/api/ops/delays', {
    onRequest: admin,
    schema: {
      tags: ['ops'], summary: 'Late orders with a classified reason', security,
      response: {
        200: z.object({
          summary: z.record(z.string(), z.number()),
          orders: z.array(z.object({
            order_id: z.string(), status: z.string(), reason: z.string(), minutes_late: z.number(),
            stage_minutes: z.object({ preparing: z.number(), finding_rider: z.number(), to_restaurant: z.number(), to_customer: z.number() }),
          })),
        }),
        ...errorResponses(401, 403),
      },
    },
  }, async () => {
    const candidates = await listOrders(
      ctx.db,
      `o.status IN ('PLACED','ACCEPTED','READY','PICKED_UP') AND o.created_at > now() - interval '1 day'
         OR (o.status = 'DELIVERED' AND o.delivered_at > o.promised_at AND o.delivered_at > now() - interval '1 day')
       ORDER BY o.promised_at NULLS LAST LIMIT 500`,
      [],
    );
    const reports = await delayReports(ctx, candidates);
    const late = candidates.flatMap((o) => {
      const r = reports.get(o.id)!;
      if (!r.late) return [];
      const stage_minutes = Object.fromEntries(Object.entries(r.stages).map(([k, v]) => [k, Math.round(v * 10) / 10])) as typeof r.stages;
      return [{ order_id: o.id, status: o.status, reason: r.reason, minutes_late: r.minutesLate, stage_minutes }];
    });
    const summary: Record<string, number> = {};
    for (const o of late) summary[o.reason] = (summary[o.reason] ?? 0) + 1;
    return { summary, orders: late };
  });

  app.get('/api/ops/surge', {
    onRequest: admin,
    schema: {
      tags: ['ops'], summary: 'Waiting orders against free rider slots, by area', security,
      response: {
        200: z.object({ cells: z.array(z.object({ center: point, waiting_orders: z.number(), free_slots: z.number(), ratio: z.number(), surge: z.boolean() })) }),
        ...errorResponses(401, 403),
      },
    },
  }, async () => {
    await surge.refresh();
    return { cells: surge.list() };
  });

  app.post('/api/ops/orders/:id/release', {
    onRequest: admin,
    schema: {
      tags: ['ops'], summary: 'Take a READY order off a rider who went silent and dispatch it again',
      description: 'Never happens automatically once a rider has accepted.', security,
      params: z.object({ id: z.string() }),
      response: { 200: z.object({ ok: z.literal(true) }), ...errorResponses(401, 403, 404, 409) },
    },
  }, async (req) => {
    const { id } = req.params;
    if (!isUuid(id)) throw notFound('Order');
    await withTx(ctx.db, async (tx) => {
      const order = await lockOrder(tx, id);
      if (!order) throw notFound('Order');
      if (order.status !== 'READY' || !order.riderId) throw conflict('NOT_RELEASABLE', 'Only an assigned order that has not been picked up can be released');
      await tx.query(
        `UPDATE orders SET rider_id = NULL, assigned_at = NULL, batched_with = NULL, dispatch_attempts = 0, next_dispatch_at = clock_timestamp() WHERE id = $1`, [id],
      );
      await releaseOffer(tx, ctx.queue, id, 'CANCELLED');
      await ctx.queue.send('dispatch-order', { orderId: id }, { tx });
    });
    ctx.queue.wake('dispatch-order');
    ctx.queue.wake('rider-available');
    ctx.events.orderChanged(id);
    return { ok: true as const };
  });
}

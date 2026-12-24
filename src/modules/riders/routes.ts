import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { App } from '../../app.js';
import type { Ctx } from '../../context.js';
import { forbidden, notFound } from '../../lib/errors.js';
import { bearer, errorResponses, lat, lng, point } from '../../lib/schemas.js';
import { actorOf, requireRole } from '../auth/auth.js';
import type { OfferService } from '../dispatch/offers.js';

export function riderRoutes(app: App, ctx: Ctx, offers: OfferService): void {
  const params = z.object({ id: z.string() });
  const offerParams = z.object({ id: z.string(), offerId: z.string() });
  const isRider = requireRole('rider');
  // Riders act only as themselves. Checked before the body, like every other access rule.
  const self = async (req: FastifyRequest) => {
    await isRider(req);
    if ((req.params as { id: string }).id !== actorOf(req).id) throw forbidden('Riders can act only as themselves');
  };

  app.post('/api/riders/:id/location', {
    onRequest: self,
    config: { rateLimit: { max: ctx.config.PING_LIMIT_PER_MINUTE, timeWindow: '1 minute' } },
    schema: {
      tags: ['riders'],
      summary: 'Send a location ping',
      description: 'Send one every 5 seconds. A rider silent for 60 seconds goes offline and gets no offers.',
      security: bearer, params,
      body: z.object({ lat, lng }),
      response: { 200: z.object({ ok: z.literal(true) }), ...errorResponses(400, 401, 403) },
    },
  }, async (req) => {
    const { cameOnline } = await ctx.locations.ping(req.params.id, req.body);
    if (cameOnline) {
      await ctx.queue.send('rider-available', { riderId: req.params.id });
      ctx.queue.wake('rider-available');
    }
    return { ok: true as const };
  });

  app.get('/api/riders/:id/offers', {
    onRequest: self,
    schema: {
      tags: ['riders'], summary: 'Live offers for this rider', security: bearer, params,
      response: { 200: z.object({ offers: z.array(z.object({ offer_id: z.string(), order_id: z.string() })) }), ...errorResponses(401, 403) },
    },
  }, async (req) => ({ offers: await offers.listLive(req.params.id) }));

  app.post('/api/riders/:id/offers/:offerId/accept', {
    onRequest: self,
    schema: {
      tags: ['riders'],
      summary: 'Accept an offer',
      description: 'No body needed. Returns 409 OFFER_EXPIRED after 30 seconds. Repeating a successful accept returns 200.',
      security: bearer, params: offerParams,
      response: {
        200: z.object({ offer_id: z.string(), order_id: z.string(), rider_id: z.string(), status: z.literal('ACCEPTED') }),
        ...errorResponses(401, 403, 404, 409),
      },
    },
  }, (req) => offers.accept(req.params.id, req.params.offerId));

  app.post('/api/riders/:id/offers/:offerId/reject', {
    onRequest: self,
    schema: {
      tags: ['riders'], summary: 'Turn an offer down so the next rider gets it at once', security: bearer, params: offerParams,
      response: { 200: z.object({ ok: z.literal(true) }), ...errorResponses(401, 403, 404, 409) },
    },
  }, async (req) => {
    await offers.reject(req.params.id, req.params.offerId);
    return { ok: true as const };
  });

  app.get('/api/riders/:id', {
    onRequest: requireRole('rider', 'admin'),
    schema: {
      tags: ['riders'], summary: 'Rider load and online state', security: bearer, params,
      response: {
        200: z.object({
          id: z.string(), capacity: z.number(), load: z.number().describe('Active orders plus live offers'),
          online: z.boolean(), location: point.nullable(), last_seen_at: z.date().nullable(),
        }),
        ...errorResponses(401, 403, 404),
      },
    },
  }, async (req) => {
    const actor = actorOf(req);
    if (actor.role === 'rider' && actor.id !== req.params.id) throw forbidden();
    const { rows } = await ctx.db.query('SELECT id, capacity, load FROM riders WHERE id::text = $1', [req.params.id]);
    if (!rows[0]) throw notFound('Rider');
    const p = await ctx.locations.position(req.params.id);
    return {
      ...(rows[0] as { id: string; capacity: number; load: number }),
      online: ctx.locations.isOnline(p),
      location: p ? { lat: p.lat, lng: p.lng } : null,
      last_seen_at: p ? new Date(p.ts) : null,
    };
  });
}

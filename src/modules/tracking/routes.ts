import { z } from 'zod';
import type { App } from '../../app.js';
import type { Ctx } from '../../context.js';
import { bearer, errorResponses } from '../../lib/schemas.js';
import { actorOf, requireRole } from '../auth/auth.js';
import type { OrderService } from '../orders/service.js';
import { openStream } from './stream.js';

export function trackingRoutes(app: App, ctx: Ctx, orders: OrderService): void {
  const auth = requireRole();

  app.get('/api/orders/:id/track', {
    onRequest: async (req) => {
      // Browsers cannot set headers on EventSource, so the token may come in the query string here only.
      const token = (req.query as { access_token?: string }).access_token;
      if (!req.headers.authorization && token) req.headers.authorization = `Bearer ${token}`;
      await auth(req);
    },
    schema: {
      tags: ['tracking'],
      summary: 'Live order tracking (Server-Sent Events)',
      description: 'Events: `snapshot` on connect, `status` when the order changes, `location` on each rider ping, `eta` every 15 seconds. '
        + 'Every event has the same JSON body: {type, order_id, status, dispatch_status, rider: {id, lat, lng} | null, eta_seconds, eta_at, updated_at}. '
        + 'The stream closes after DELIVERED or CANCELLED. Browsers may pass the token as ?access_token=.',
      security: bearer,
      params: z.object({ id: z.string() }),
      querystring: z.object({ access_token: z.string().optional() }),
      response: { 200: z.string().describe('text/event-stream'), ...errorResponses(401, 403, 404) },
    },
  }, async (req, reply) => {
    const { id } = await orders.getFor(actorOf(req), req.params.id);

    reply.hijack();
    await openStream(app, ctx, id, reply.raw, req.log);
  });
}

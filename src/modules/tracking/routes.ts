import { z } from 'zod';
import type { App } from '../../app.js';
import type { Ctx } from '../../context.js';
import { errorResponses } from '../../lib/schemas.js';
import { actorOf, requireRole } from '../auth/auth.js';
import { findOrder, type Order } from '../orders/repository.js';
import type { OrderService } from '../orders/service.js';
import { isFinal } from '../orders/state-machine.js';
import { riderChannel, type RiderPosition } from '../riders/location-store.js';
import { orderChannel } from './events.js';
import { etaSeconds } from './eta.js';

const HEARTBEAT_MS = 15_000;

function payload(type: string, order: Order, rider: RiderPosition | null) {
  const eta = etaSeconds(order, rider);
  return {
    type,
    order_id: order.id,
    status: order.status,
    dispatch_status: order.dispatchStatus,
    rider: order.riderId ? { id: order.riderId, lat: rider?.lat ?? null, lng: rider?.lng ?? null } : null,
    eta_seconds: eta,
    eta_at: eta === null ? null : new Date(Date.now() + eta * 1000).toISOString(),
    updated_at: new Date().toISOString(),
  };
}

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
      security: [{ bearer: [] }],
      params: z.object({ id: z.string() }),
      querystring: z.object({ access_token: z.string().optional() }),
      response: { 200: z.string().describe('text/event-stream'), ...errorResponses(401, 403, 404) },
    },
  }, async (req, reply) => {
    const { id } = await orders.getFor(actorOf(req), req.params.id);

    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      'Access-Control-Allow-Origin': '*',
    });
    res.write('retry: 3000\n\n');

    let order: Order | null = null;
    let rider: RiderPosition | null = null;
    let eventId = 0;
    let closed = false;
    let leaveRider: (() => void) | null = null;
    let watchedRider: string | null = null;
    const cleanups: (() => void)[] = [];

    const close = () => {
      if (closed) return;
      closed = true;
      leaveRider?.();
      cleanups.forEach((fn) => fn());
      res.end();
    };
    const send = (type: string) => {
      if (closed || !order) return;
      // A client that stopped reading would otherwise buffer without limit.
      if (res.writableLength > 256 * 1024) return close();
      res.write(`id: ${++eventId}\nevent: ${type}\ndata: ${JSON.stringify(payload(type, order, rider))}\n\n`);
      if (isFinal(order.status)) close();
    };
    const onLocation = (message: string) => {
      rider = JSON.parse(message) as RiderPosition;
      send('location');
    };
    const refresh = async (type: string) => {
      order = await findOrder(ctx.db, id);
      const next = order && !isFinal(order.status) ? order.riderId : null;
      if (next !== watchedRider) {
        leaveRider?.();
        leaveRider = null;
        rider = null;
        watchedRider = next;
        if (next) {
          leaveRider = await ctx.events.subscribe(riderChannel(next), onLocation);
          if (closed) return leaveRider();
          rider ??= await ctx.locations.position(next);
        }
      }
      send(type);
    };
    // Refreshes run one at a time, so statuses always go out in order.
    let chain: Promise<void> = Promise.resolve();
    const enqueue = (type: string) => {
      chain = chain.then(() => (closed ? undefined : refresh(type))).catch((err) => {
        req.log.error({ err }, 'tracking stream failed');
        close(); // The client reconnects and gets a fresh snapshot.
      });
    };

    res.on('close', close);
    app.openStreams.add(close);
    cleanups.push(() => app.openStreams.delete(close));
    try {
      // Subscribe before the first read, so a change in between is not missed.
      const leave = await ctx.events.subscribe(orderChannel(id), () => enqueue('status'));
      cleanups.push(leave);
      if (closed) return leave();
    } catch (err) {
      req.log.error({ err }, 'could not subscribe');
      return close();
    }
    enqueue('snapshot');
    const heartbeat = setInterval(() => send('eta'), HEARTBEAT_MS);
    cleanups.push(() => clearInterval(heartbeat));
  });
}

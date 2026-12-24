import type { ServerResponse } from 'node:http';
import type { FastifyBaseLogger } from 'fastify';
import type { App } from '../../app.js';
import type { Ctx } from '../../context.js';
import { findOrder, type Order } from '../orders/repository.js';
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

/** Serves one customer's event stream until the order is final, the client leaves or the server stops. */
export async function openStream(app: App, ctx: Ctx, id: string, res: ServerResponse, log: FastifyBaseLogger): Promise<void> {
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
      log.error({ err }, 'tracking stream failed');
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
    log.error({ err }, 'could not subscribe');
    return close();
  }
  enqueue('snapshot');
  const heartbeat = setInterval(() => send('eta'), HEARTBEAT_MS);
  cleanups.push(() => clearInterval(heartbeat));
}

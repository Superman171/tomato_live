import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { App } from '../src/app.js';
import { backgroundErrors, client, north, startApp, until, type Client } from './helpers.js';

let app: App;
let c: Client;
let base: string;
beforeAll(async () => {
  app = await startApp();
  c = client(app);
  await app.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await app.close();
  expect(backgroundErrors).toEqual([]);
});

async function open(orderId: string, init: { header?: string; query?: string }) {
  const res = await fetch(`${base}/api/orders/${orderId}/track${init.query ? `?access_token=${init.query}` : ''}`, {
    headers: init.header ? { authorization: `Bearer ${init.header}` } : {},
  });
  const events: any[] = [];
  let ended = false;
  void (async () => {
    let buffer = '';
    for await (const chunk of res.body!.pipeThrough(new TextDecoderStream())) {
      buffer += chunk;
      const parts = buffer.split('\n\n');
      buffer = parts.pop()!;
      for (const part of parts) {
        const data = part.match(/^data: (.*)$/m);
        if (data) events.push(JSON.parse(data[1]!));
      }
    }
    ended = true;
  })().catch(() => {});
  return { res, events, ended: () => ended };
}

describe('tracking stream', () => {
  it('follows an order from placement to delivery with a falling ETA', async () => {
    const { customers: [customer], restaurants: [r], riders: [rider] } = await c.actors({ riders: 1 });
    const at = await c.restaurantAt(r!.id);
    const drop = north(at, 3_000);
    const { body: order } = await c.place(customer!, r!, undefined, { drop });
    const s = await open(order.id, { header: customer!.token });
    expect(s.res.headers.get('content-type')).toContain('text/event-stream');
    const seen = (match: object) => until(async () => s.events.find((e) => Object.entries(match).every(([k, v]) => e[k] === v)));

    expect(await seen({ type: 'snapshot' })).toMatchObject({ order_id: order.id, status: 'PLACED', rider: null });
    await c.pay(order);
    await seen({ status: 'ACCEPTED' });
    await c.ping(rider!, north(at, 1_000));
    await c.status(order, 'READY', r!);
    await seen({ status: 'READY' });
    const offer = await until(async () => (await c.offers(rider!))[0]);
    await c.accept(rider!, offer.offer_id);
    const assigned = await seen({ dispatch_status: 'ASSIGNED' });
    expect(assigned.rider.id).toBe(rider!.id);
    expect(assigned.rider.lat).toBeCloseTo(north(at, 1_000).lat, 5);

    await c.ping(rider!, at);
    const moved = await seen({ type: 'location' });
    expect(moved.rider.lat).toBeCloseTo(at.lat, 5);
    expect(moved.eta_seconds).toBeLessThan(assigned.eta_seconds);
    await c.status(order, 'PICKED_UP', rider!);
    const picked = await seen({ status: 'PICKED_UP' });
    await c.ping(rider!, north(at, 2_500));
    const close = await until(async () => s.events.find((e) => e.type === 'location' && e.status === 'PICKED_UP'));
    expect(close.eta_seconds).toBeLessThan(picked.eta_seconds);
    expect(close.eta_seconds).toBeGreaterThan(0);
    await c.status(order, 'DELIVERED', rider!);
    expect((await seen({ status: 'DELIVERED' })).eta_seconds).toBe(0);
    await until(async () => s.ended());
  });

  it('accepts the token in the query string and cleans up when the client leaves', async () => {
    const { customers: [customer], restaurants: [r] } = await c.actors({});
    const { body: order } = await c.place(customer!, r!);
    const before = app.openStreams.size;
    const s = await open(order.id, { query: customer!.token });
    await until(async () => s.events.length === 1);
    expect(app.openStreams.size).toBe(before + 1);
    expect((await fetch(`${base}/api/orders/${order.id}/track`)).status).toBe(401);
    await c.status(order, 'CANCELLED', customer!);
    await until(async () => s.ended());
    expect(app.openStreams.size).toBe(before);
  });
});

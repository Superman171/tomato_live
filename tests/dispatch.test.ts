import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { App } from '../src/app.js';
import { backgroundErrors, client, north, startApp, until, type Actor, type Client } from './helpers.js';

let app: App;
let c: Client;
beforeAll(async () => { app = await startApp({ IDLE_POLL_SECONDS: '2' }); c = client(app); });
afterAll(async () => {
  await app.close();
  expect(backgroundErrors).toEqual([]);
});

const offerFor = (rider: Actor, orderId: string, ms?: number) => until(async () => (await c.offers(rider)).find((o) => o.order_id === orderId), ms);
const liveOffers = async (orderId: string) =>
  (await app.ctx.db.query(`SELECT * FROM offers WHERE order_id = $1 AND status IN ('PENDING','ACCEPTED')`, [orderId])).rows;
const view = async (orderId: string, who: Actor) => (await c.call('GET', `/api/orders/${orderId}`, who.token)).body;

/** One restaurant with riders pinging at the given distances from it. */
async function scene(distances: number[], capacity = 2) {
  const s = await c.actors({ riders: distances.length, rider_capacity: capacity });
  const at = await c.restaurantAt(s.restaurants[0]!.id);
  await Promise.all(s.riders.map((r, i) => c.ping(r, north(at, distances[i]!))));
  return { at, riders: s.riders, customer: s.customers[0]!, restaurant: s.restaurants[0]! };
}

describe('choosing a rider', () => {
  it('offers to the nearest, then the next nearest after expiry and rejection', async () => {
    const s = await scene([900, 100, 500]);
    const [far, near, mid] = s.riders as [Actor, Actor, Actor];
    const order = await c.ready(s.customer, s.restaurant);
    const first = await offerFor(near, order.id);
    expect(Object.keys(first).sort()).toEqual(['offer_id', 'order_id']);
    expect(await c.offers(mid)).toEqual([]);

    await c.lapse(order.id);
    const second = await offerFor(mid, order.id);
    expect(await c.offers(near)).toEqual([]);
    const late = await c.accept(near, first.offer_id);
    expect(late.status).toBe(409);
    expect(late.body.error.code).toBe('OFFER_EXPIRED');

    await c.call('POST', `/api/riders/${mid.id}/offers/${second.offer_id}/reject`, mid.token);
    const third = await offerFor(far, order.id);
    expect((await c.accept(far, third.offer_id)).status).toBe(200);
    expect(await view(order.id, s.customer)).toMatchObject({ status: 'READY', rider_id: far.id, dispatch_status: 'ASSIGNED' });
    expect(await Promise.all([near, mid, far].map((r) => c.load(r.id)))).toEqual([0, 0, 1]);
  });

  it('skips riders who are silent for 60 seconds or out of range', async () => {
    const s = await scene([100, 700, 50_000]);
    const [silent, active, distant] = s.riders as [Actor, Actor, Actor];
    await app.ctx.redis.hset(`rider:${silent.id}`, 'ts', Date.now() - 61_000);
    const order = await c.ready(s.customer, s.restaurant);
    await offerFor(active, order.id);
    expect(await c.offers(silent)).toEqual([]);
    expect(await c.offers(distant)).toEqual([]);
    expect((await c.call('GET', `/api/riders/${silent.id}`, silent.token)).body.online).toBe(false);
  });

  it('removes silent riders from the index and brings them back with one ping', async () => {
    const s = await scene([100]);
    const rider = s.riders[0]!;
    await app.ctx.redis.zadd('riders:seen', Date.now() - 61_000, rider.id);
    await app.ctx.redis.hset(`rider:${rider.id}`, 'ts', Date.now() - 61_000);
    await until(async () => (await app.ctx.redis.zscore('riders:geo', rider.id)) === null);
    const order = await c.ready(s.customer, s.restaurant);
    await until(async () => (await view(order.id, s.customer)).dispatch_status === 'SEARCHING');
    await c.ping(rider, north(s.at, 100));
    await offerFor(rider, order.id);
  });

  it('batches a second order only within 300 m of the nearest rider', async () => {
    const s = await scene([200, 5_000]);
    const [carrier, other] = s.riders as [Actor, Actor];
    const drop = north(s.at, 1_500);
    const one = await c.ready(s.customer, s.restaurant, { drop });
    await c.accept(carrier, (await offerFor(carrier, one.id)).offer_id);
    await c.ping(other, north(s.at, 50));
    const two = await c.ready(s.customer, s.restaurant, { drop: north(drop, 300) });
    const offer = await offerFor(carrier, two.id);
    await c.accept(carrier, offer.offer_id);
    expect((await view(two.id, s.customer)).batched_with).toBe(one.id);

    const t = await scene([800, 5_000]);
    const three = await c.ready(t.customer, t.restaurant, { drop });
    await c.accept(t.riders[0]!, (await offerFor(t.riders[0]!, three.id)).offer_id);
    await c.ping(t.riders[1]!, north(t.at, 50));
    await offerFor(t.riders[1]!, (await c.ready(t.customer, t.restaurant, { drop })).id);
  });

  it('marks an area with too few riders as surging', async () => {
    const s = await scene([]);
    await Promise.all([1, 2, 3].map(() => c.ready(s.customer, s.restaurant)));
    const { body } = await c.call('GET', '/api/ops/surge', await c.adminToken());
    const cell = body.cells.find((x: any) => Math.abs(x.center.lat - s.at.lat) <= 0.011 && Math.abs(x.center.lng - s.at.lng) <= 0.011);
    expect(cell).toMatchObject({ waiting_orders: 3, surge: true });
  });
});

describe('races', () => {
  it('makes one offer when 20 workers dispatch the same order at once', async () => {
    const s = await scene([100, 200, 300, 400, 500]);
    const order = await c.ready(s.customer, s.restaurant);
    const results = await Promise.all(Array.from({ length: 20 }, () => app.dispatcher.dispatch(order.id)));
    expect(results.filter(Boolean).length).toBeLessThanOrEqual(1);
    expect(await liveOffers(order.id)).toHaveLength(1);
    const loads = await Promise.all(s.riders.map((r) => c.load(r.id)));
    expect(loads.reduce((a, b) => a + b)).toBe(1);
  });

  it('never exceeds capacity when 50 orders want one rider', async () => {
    const s = await scene([100]);
    const rider = s.riders[0]!;
    const orders = await Promise.all(Array.from({ length: 50 }, () => c.ready(s.customer, s.restaurant)));
    await Promise.all(orders.map((o) => app.dispatcher.dispatch(o.id)));
    const offers = await c.offers(rider);
    expect(offers).toHaveLength(2);
    expect(await c.load(rider.id)).toBe(2);
    const accepted = await Promise.all(offers.map((o) => c.accept(rider, o.offer_id)));
    expect(accepted.map((a) => a.status)).toEqual([200, 200]);
    // Delivering one frees exactly one slot, and a waiting order takes it.
    await c.status({ id: offers[0]!.order_id }, 'PICKED_UP', rider);
    await c.status({ id: offers[0]!.order_id }, 'DELIVERED', rider);
    await until(async () => (await c.offers(rider)).length === 1);
    expect(await c.load(rider.id)).toBe(2);
  });

  it('treats 10 identical accepts as one assignment', async () => {
    const s = await scene([100]);
    const order = await c.ready(s.customer, s.restaurant);
    const offer = await offerFor(s.riders[0]!, order.id);
    const replies = await Promise.all(Array.from({ length: 10 }, () => c.accept(s.riders[0]!, offer.offer_id)));
    expect(replies.every((r) => r.status === 200)).toBe(true);
    expect(await c.load(s.riders[0]!.id)).toBe(1);
  });

  it('refuses a rider who tries to take an offer made to another', async () => {
    const s = await scene([100, 500]);
    const order = await c.ready(s.customer, s.restaurant);
    const offer = await offerFor(s.riders[0]!, order.id);
    expect((await c.accept(s.riders[1]!, offer.offer_id)).status).toBe(403);
  });

  it('lets exactly one of accept and expire win', async () => {
    for (let i = 0; i < 10; i++) {
      const s = await scene([100, 400]);
      const [a, b] = s.riders as [Actor, Actor];
      const order = await c.ready(s.customer, s.restaurant);
      const offer = await offerFor(a, order.id);
      await app.ctx.db.query(`UPDATE offers SET expires_at = clock_timestamp() + make_interval(secs => $2) WHERE id = $1`, [offer.offer_id, Math.random() * 0.02]);
      await new Promise((r) => setTimeout(r, Math.random() * 20));
      const [accepted] = await Promise.all([c.accept(a, offer.offer_id), expire(offer.offer_id), expire(offer.offer_id)]);
      if (accepted.status === 200) {
        expect(await view(order.id, s.customer)).toMatchObject({ rider_id: a.id });
        expect(await c.load(a.id)).toBe(1);
      } else {
        expect(accepted.body.error.code).toBe('OFFER_EXPIRED');
        await offerFor(b, order.id);
        expect(await c.load(a.id)).toBe(0);
      }
      expect(await liveOffers(order.id)).toHaveLength(1);
    }
  });

  it('never leaves a rider on an order cancelled during the accept', async () => {
    for (let i = 0; i < 10; i++) {
      const s = await scene([100]);
      const rider = s.riders[0]!;
      const order = await c.ready(s.customer, s.restaurant);
      const offer = await offerFor(rider, order.id);
      const [, cancelled] = await Promise.all([c.accept(rider, offer.offer_id), c.status(order, 'CANCELLED', s.restaurant)]);
      expect(cancelled.status).toBe(200);
      expect(await view(order.id, s.customer)).toMatchObject({ status: 'CANCELLED', rider_id: null, payment_status: 'REFUND_PENDING' });
      expect(await c.load(rider.id)).toBe(0);
      expect(await liveOffers(order.id)).toHaveLength(0);
    }
  });

  it('gives a lapsed order back to a rider once nobody fresh is left', async () => {
    const s = await scene([100]);
    const order = await c.ready(s.customer, s.restaurant);
    const offer = await offerFor(s.riders[0]!, order.id);
    await c.lapse(order.id);
    await until(async () => (await c.offers(s.riders[0]!)).length === 0);
    await until(async () => (await liveOffers(order.id)).length === 0);
    await app.ctx.db.query(`UPDATE offers SET closed_at = closed_at - interval '30 seconds' WHERE id = $1`, [offer.offer_id]);
    await offerFor(s.riders[0]!, order.id);
  });
});

describe('recovery', () => {
  it('assigns orders whose jobs were lost', async () => {
    const s = await scene([100]);
    const order = await c.paid(s.customer, s.restaurant);
    // READY with no job behind it, as if the queue had been wiped.
    await app.ctx.db.query(`UPDATE orders SET status = 'READY', ready_at = now(), next_dispatch_at = now() WHERE id = $1`, [order.id]);
    await offerFor(s.riders[0]!, order.id);
  });

  it('does not let old unreachable orders hold back a new one', async () => {
    const stuck = await scene([]);
    const old = await c.ready(stuck.customer, stuck.restaurant);
    await app.ctx.db.query(
      `INSERT INTO orders (id, customer_id, restaurant_id, status, payment_status, total_paise, drop_lat, drop_lng, ready_at, next_dispatch_at)
       SELECT gen_random_uuid(), customer_id, restaurant_id, 'READY', 'PAID', 100, drop_lat, drop_lng, now() - interval '1 hour', now()
       FROM orders, generate_series(1, 300) WHERE id = $1`, [old.id]);
    const s = await scene([100]);
    const order = await c.paid(s.customer, s.restaurant);
    await app.ctx.db.query(`UPDATE orders SET status = 'READY', ready_at = now(), next_dispatch_at = now() WHERE id = $1`, [order.id]);
    await offerFor(s.riders[0]!, order.id, 20_000);
    await app.ctx.db.query(`UPDATE orders SET status = 'CANCELLED' WHERE restaurant_id = $1`, [stuck.restaurant.id]);
  });

  it('survives losing all rider positions', async () => {
    const s = await scene([100]);
    const rider = s.riders[0]!;
    await app.ctx.redis.zrem('riders:geo', rider.id);
    await app.ctx.redis.zrem('riders:seen', rider.id);
    await app.ctx.redis.del(`rider:${rider.id}`);
    const order = await c.ready(s.customer, s.restaurant);
    await c.ping(rider, north(s.at, 100));
    await offerFor(rider, order.id);
  });

  it('lets an admin take an order off a silent rider', async () => {
    const s = await scene([100, 400]);
    const [a, b] = s.riders as [Actor, Actor];
    const order = await c.ready(s.customer, s.restaurant);
    await c.accept(a, (await offerFor(a, order.id)).offer_id);
    expect((await c.call('POST', `/api/ops/orders/${order.id}/release`, await c.adminToken())).status).toBe(200);
    await offerFor(b, order.id);
    expect(await c.load(a.id)).toBe(0);
  });

  it('finishes a running sweep before closing the database', async () => {
    const other = await startApp();
    let progress = '';
    other.dispatcher.sweep = async () => {
      progress = 'started';
      await new Promise((r) => setTimeout(r, 500));
      await other.ctx.db.query('SELECT 1');
      progress = 'finished';
    };
    await until(async () => progress === 'started');
    await other.close();
    expect(progress).toBe('finished');
  });
});

async function expire(offerId: string) {
  await app.offers.expire(offerId);
}

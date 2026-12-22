/**
 * Drives a running deployment through its public API only: riders move, ping, poll, accept and
 * deliver while orders arrive at a steady rate. Exits 1 if any dispatch rule is broken.
 *
 *   npm run simulate                                   200 orders, 100 riders, local server
 *   npx tsx scripts/simulate.ts --url https://app.example.com --orders 300 --minutes 2
 */
import { createHmac, randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { randomPointNear, type Point } from '../src/lib/geo.js';

const { values: args } = parseArgs({
  options: {
    url: { type: 'string', default: 'http://localhost:3000' },
    orders: { type: 'string', default: '200' },
    riders: { type: 'string', default: '100' },
    minutes: { type: 'string', default: '2' },
    capacity: { type: 'string', default: '2' },
    /** Seconds a rider needs for each leg. Real trips are compressed so a run fits in minutes. */
    leg: { type: 'string', default: '8' },
    /** Share of offers riders ignore, to exercise the timeout. */
    ignore: { type: 'string', default: '0.03' },
    secret: { type: 'string', default: process.env.PAYMENT_WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test' },
    lat: { type: 'string', default: '19.076' },
    lng: { type: 'string', default: '72.8777' },
  },
});
const num = (v: string) => Number(v);
const ORDERS = num(args.orders);
const RIDERS = num(args.riders);
const CAPACITY = num(args.capacity);
const LEG_MS = num(args.leg) * 1000;
const near: Point = { lat: num(args.lat), lng: num(args.lng) };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Actor { id: string; token: string }
interface Tracked { id: string; customer: Actor; readyAt: number; assignedAt?: number; riders: Set<string>; delivered: boolean }

const latencies: number[] = [];
let failures = 0;
async function call(method: string, path: string, token?: string, body?: unknown, headers: Record<string, string> = {}) {
  const started = performance.now();
  try {
    const res = await fetch(args.url + path, {
      method,
      signal: AbortSignal.timeout(30_000),
      headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    });
    const json: any = await res.json();
    latencies.push(performance.now() - started);
    if (res.status >= 500) failures++;
    return { status: res.status, json };
  } catch (err) {
    failures++;
    return { status: 0, json: { error: { message: String(err) } } as any };
  }
}

const orders = new Map<string, Tracked>();
const breaches: string[] = [];
let running = true;
/** Offers riders let lapse on purpose. Each makes its order wait about 30 seconds. */
let ignored = 0;

class Rider {
  private at: Point = randomPointNear(near, 2_000);
  private active = new Set<string>();
  private readonly handled = new Set<string>();
  constructor(private readonly me: Actor) {}

  async run() {
    await sleep(Math.random() * 1_000);
    await Promise.all([this.pinging(), this.polling()]);
  }

  private async pinging() {
    while (running) {
      await call('POST', `/api/riders/${this.me.id}/location`, this.me.token, this.at);
      await sleep(5_000);
    }
  }

  private async polling() {
    while (running) {
      const { status, json } = await call('GET', `/api/riders/${this.me.id}/offers`, this.me.token);
      if (status === 200) {
        for (const offer of json.offers) {
          if (this.handled.has(offer.offer_id)) continue;
          this.handled.add(offer.offer_id);
          if (Math.random() < num(args.ignore)) ignored++;
          else void this.accept(offer.offer_id, offer.order_id);
        }
      }
      await sleep(1_000);
    }
  }

  private async accept(offerId: string, orderId: string) {
    // Two identical accepts at once, as a phone on a bad network might send.
    const [a, b] = await Promise.all([1, 2].map(() => call('POST', `/api/riders/${this.me.id}/offers/${offerId}/accept`, this.me.token)));
    if (a!.status !== 200 && b!.status !== 200) return;
    const order = orders.get(orderId);
    if (!order) return;
    order.assignedAt ??= Date.now();
    order.riders.add(this.me.id);
    if (order.riders.size > 1) breaches.push(`order ${orderId} was accepted by ${order.riders.size} riders`);
    this.active.add(orderId);
    if (this.active.size > CAPACITY) breaches.push(`rider ${this.me.id} holds ${this.active.size} orders`);

    const { json } = await call('GET', `/api/orders/${orderId}`, this.me.token);
    await this.travel(json.pickup);
    await this.move(orderId, 'PICKED_UP');
    await this.travel(json.drop);
    this.active.delete(orderId);
    if (await this.move(orderId, 'DELIVERED')) order.delivered = true;
  }

  private async move(orderId: string, status: string) {
    for (let i = 0; i < 3; i++) {
      const res = await call('POST', `/api/orders/${orderId}/status`, this.me.token, { status });
      if (res.status === 200) return true;
      if (res.status >= 400 && res.status < 500) {
        breaches.push(`${status} was refused for ${orderId}: ${JSON.stringify(res.json)}`);
        return false;
      }
      await sleep(500);
    }
    return false;
  }

  private async travel(to: Point) {
    const steps = 4;
    const from = this.at;
    for (let i = 1; i <= steps; i++) {
      await sleep(LEG_MS / steps);
      this.at = { lat: from.lat + ((to.lat - from.lat) * i) / steps, lng: from.lng + ((to.lng - from.lng) * i) / steps };
    }
  }
}

const stream = { opened: 0, events: 0, locations: 0, delivered: 0 };
async function track(order: Tracked) {
  try {
    const res = await fetch(`${args.url}/api/orders/${order.id}/track`, { headers: { authorization: `Bearer ${order.customer.token}` } });
    if (!res.ok || !res.body) return;
    stream.opened++;
    let buffer = '';
    for await (const chunk of res.body.pipeThrough(new TextDecoderStream())) {
      buffer += chunk;
      const parts = buffer.split('\n\n');
      buffer = parts.pop() ?? '';
      for (const part of parts) {
        const data = part.split('\n').find((l) => l.startsWith('data: '));
        if (!data) continue;
        const event = JSON.parse(data.slice(6));
        stream.events++;
        if (event.type === 'location') stream.locations++;
        if (event.status === 'DELIVERED') stream.delivered++;
      }
    }
  } catch { /* the run ended with the stream open */ }
}

async function placeOrder(customer: Actor, restaurant: Actor, n: number) {
  const key = randomUUID();
  const body = { restaurant_id: restaurant.id, drop: randomPointNear(near, 3_000) };
  // Every tenth order is sent twice at once with the same key.
  const sends = await Promise.all(Array.from({ length: n % 10 === 0 ? 2 : 1 }, () => call('POST', '/api/orders', customer.token, body, { 'Idempotency-Key': key })));
  const ids = new Set(sends.filter((s) => s.status === 201).map((s) => s.json.id));
  if (ids.size > 1) breaches.push(`one Idempotency-Key made ${ids.size} orders`);
  const order = sends.find((s) => s.status === 201)?.json;
  if (!order) return breaches.push(`order was refused: ${JSON.stringify(sends[0]!.json)}`);

  const event = JSON.stringify({ id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: order.id, amount: order.total } });
  const t = Math.floor(Date.now() / 1000);
  const signature = `t=${t},v1=${createHmac('sha256', args.secret).update(`${t}.${event}`).digest('hex')}`;
  const paid = await call('POST', '/api/payments/webhook', undefined, event, { 'X-Signature': signature });
  if (paid.status !== 200) return breaches.push(`payment was refused: ${JSON.stringify(paid.json)}`);

  const tracked: Tracked = { id: order.id, customer, readyAt: Date.now(), riders: new Set(), delivered: false };
  orders.set(order.id, tracked);
  if (n % 10 === 0) void track(tracked);
  const ready = await call('POST', `/api/orders/${order.id}/status`, restaurant.token, { status: 'READY' });
  if (ready.status !== 200) breaches.push(`READY was refused: ${JSON.stringify(ready.json)}`);
}

const percentile = (list: number[], p: number) => [...list].sort((a, b) => a - b)[Math.min(list.length - 1, Math.floor(list.length * p))] ?? NaN;

const actors = (await call('POST', '/api/eval/actors', undefined, { riders: RIDERS, restaurants: 20, customers: 50, near, rider_capacity: CAPACITY })).json;
if (!actors.riders) throw new Error(`Could not create actors: ${JSON.stringify(actors)}`);
console.log(`${args.url}: ${ORDERS} orders over ${args.minutes} min, ${RIDERS} riders with capacity ${CAPACITY}`);
const riders = actors.riders.map((r: Actor) => new Rider(r).run());
await sleep(1_500);

const gap = (num(args.minutes) * 60_000) / ORDERS;
const start = Date.now();
const placing: Promise<unknown>[] = [];
const progress = setInterval(() => {
  const all = [...orders.values()];
  console.log(`  ${Math.round((Date.now() - start) / 1000)}s  placed ${all.length}  assigned ${all.filter((o) => o.assignedAt).length}  delivered ${all.filter((o) => o.delivered).length}`);
}, 15_000);
for (let i = 0; i < ORDERS; i++) {
  await sleep(Math.max(0, start + i * gap - Date.now()));
  placing.push(placeOrder(actors.customers[i % actors.customers.length], actors.restaurants[i % actors.restaurants.length], i));
}
await Promise.all(placing);
const deadline = Date.now() + 180_000;
while (Date.now() < deadline && [...orders.values()].some((o) => !o.delivered)) await sleep(500);
running = false;
clearInterval(progress);
await Promise.all(riders);

// Compare what riders believe with what the server recorded.
const list = [...orders.values()];
for (let i = 0; i < list.length; i += 20) {
  await Promise.all(list.slice(i, i + 20).map(async (o) => {
    const { json } = await call('GET', `/api/orders/${o.id}`, o.customer.token);
    if (o.riders.size === 1 && json.rider_id !== [...o.riders][0]) breaches.push(`order ${o.id}: the server has a different rider`);
  }));
}

const waits = list.flatMap((o) => (o.assignedAt ? [(o.assignedAt - o.readyAt) / 1000] : []));
const unassigned = list.filter((o) => !o.assignedAt).length;
console.log(`
Orders placed        ${list.length}/${ORDERS}
Never assigned       ${unassigned}
Delivered            ${list.filter((o) => o.delivered).length}
READY to accepted    median ${percentile(waits, 0.5).toFixed(1)}s, p95 ${percentile(waits, 0.95).toFixed(1)}s, max ${percentile(waits, 1).toFixed(1)}s
Offers ignored       ${ignored} on purpose, each adds about 30s to its order
API latency          median ${percentile(latencies, 0.5).toFixed(0)}ms, p95 ${percentile(latencies, 0.95).toFixed(0)}ms over ${latencies.length} requests
Failed requests      ${failures}
Tracking streams     ${stream.opened} opened, ${stream.events} events, ${stream.locations} locations, ${stream.delivered} saw DELIVERED
Rule breaches        ${breaches.length}`);
breaches.slice(0, 20).forEach((b) => console.log(`  - ${b}`));
const ok = breaches.length === 0 && unassigned === 0 && list.length === ORDERS && failures === 0;
console.log(ok ? '\nPASS' : '\nFAIL');
process.exit(ok ? 0 : 1);

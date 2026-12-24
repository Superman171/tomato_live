import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { App } from '../src/app.js';
import { backgroundErrors, client, signature, startApp, type Client } from './helpers.js';

let app: App;
let c: Client;
beforeAll(async () => { app = await startApp(); c = client(app); });
afterAll(async () => {
  await app.close();
  expect(backgroundErrors).toEqual([]);
});

const expectError = (res: { status: number; body: any }, status: number, code?: string) => {
  expect(res.status).toBe(status);
  expect(Object.keys(res.body)).toEqual(['error']);
  expect(res.body.error).toMatchObject({ code: code ?? expect.any(String), message: expect.any(String), details: expect.any(Array), request_id: expect.any(String) });
};

describe('contract', () => {
  it('returns eval actors in the exact shape of the brief', async () => {
    const { status, body } = await c.call('POST', '/api/eval/actors', undefined, { riders: 2, restaurants: 1, customers: 1, near: { lat: 19, lng: 72 }, rider_capacity: 3 });
    expect(status).toBe(200);
    expect(Object.keys(body).sort()).toEqual(['customers', 'restaurants', 'riders']);
    expect(body.riders).toHaveLength(2);
    expect(Object.keys(body.riders[0]).sort()).toEqual(['capacity', 'id', 'token']);
    expect(body.riders[0].capacity).toBe(3);
    expect(Object.keys(body.restaurants[0]).sort()).toEqual(['id', 'token']);
    expect(Object.keys(body.customers[0]).sort()).toEqual(['id', 'token']);
  });

  it('hides eval actors when the flag is off', async () => {
    const off = await startApp({ EVAL_ENABLED: 'false' });
    expectError(await client(off).call('POST', '/api/eval/actors', undefined, {}), 404);
    await off.close();
  });

  it('documents every route in the brief', async () => {
    const { body } = await c.call('GET', '/openapi.json');
    for (const path of ['/api/orders', '/api/orders/{id}', '/api/orders/{id}/status', '/api/orders/{id}/track', '/api/riders/{id}/location',
      '/api/riders/{id}/offers', '/api/riders/{id}/offers/{offerId}/accept', '/api/payments/webhook', '/api/eval/actors', '/api/support/ask']) {
      expect(body.paths).toHaveProperty([path]);
    }
    expect((await app.inject('/docs')).statusCode).toBe(200);
  });
});

describe('auth and errors', () => {
  it('uses one error format for every kind of failure', async () => {
    const { customers: [customer], restaurants: [restaurant] } = await c.actors({});
    expectError(await c.call('GET', '/nope'), 404, 'NOT_FOUND');
    expectError(await c.call('GET', `/api/orders/${randomUUID()}`), 401, 'UNAUTHORIZED');
    expectError(await c.call('GET', `/api/orders/${randomUUID()}`, 'not-a-token'), 401, 'UNAUTHORIZED');
    expectError(await c.call('GET', `/api/orders/${randomUUID()}`, customer!.token), 404, 'NOT_FOUND');
    expectError(await c.call('GET', '/api/orders/not-an-id', customer!.token), 404, 'NOT_FOUND');
    expectError(await c.call('POST', '/api/orders', customer!.token, '{broken', { 'idempotency-key': 'k' }), 400, 'INVALID_JSON');
    expectError(await c.call('POST', '/api/orders', customer!.token, {}, { 'idempotency-key': 'k' }), 400, 'VALIDATION_ERROR');
    expectError(await c.place(customer!, restaurant!, undefined, { items: [{ quantity: 0 }] }), 400, 'VALIDATION_ERROR');
    expectError(await c.place(customer!, restaurant!, undefined, { drop: { lat: 200, lng: 0 } }), 400, 'VALIDATION_ERROR');
    expectError(await c.place(restaurant!, restaurant!), 403, 'FORBIDDEN');
  });

  it('registers and signs in, but never registers an admin', async () => {
    const email = `${randomUUID()}@test.local`;
    const account = { email, password: 'long-enough', name: 'Asha', role: 'customer' };
    expect((await c.call('POST', '/api/auth/register', undefined, account)).status).toBe(201);
    expectError(await c.call('POST', '/api/auth/register', undefined, account), 409, 'EMAIL_TAKEN');
    expectError(await c.call('POST', '/api/auth/register', undefined, { ...account, email: `x${email}`, role: 'admin' }), 400);
    expect((await c.call('POST', '/api/auth/login', undefined, { email, password: 'long-enough' })).body.token).toBeTruthy();
    expectError(await c.call('POST', '/api/auth/login', undefined, { email, password: 'wrong-password' }), 401, 'INVALID_CREDENTIALS');
  });

  it('has a working test login for every role', async () => {
    const login = async (role: string) => {
      const { status, body } = await c.call('POST', '/api/auth/login', undefined, { email: `${role}@tomato.test`, password: 'tomato-demo' });
      expect([status, body.role]).toEqual([200, role]);
      return body as { id: string; token: string };
    };
    const [customer, restaurant, , admin] = await Promise.all(['customer', 'restaurant', 'rider', 'admin'].map(login));
    const order = await c.paid(customer!, restaurant!);
    expect((await c.status(order, 'READY', restaurant!)).status).toBe(200);
    expect((await c.call('GET', '/api/ops/delays', admin!.token)).status).toBe(200);
    expect((await c.status(order, 'CANCELLED', restaurant!)).status).toBe(200);
  });

  it('refuses a token once it expires, even if it was accepted before', async () => {
    const { customers: [customer] } = await c.actors({});
    const token = app.jwt.sign({ sub: customer!.id, role: 'customer' }, { expiresIn: '1s' });
    expect((await c.call('GET', '/api/orders', token)).status).toBe(200);
    await new Promise((r) => setTimeout(r, 2_100));
    expectError(await c.call('GET', '/api/orders', token), 401, 'UNAUTHORIZED');
  });

  it('keeps people out of orders and riders that are not theirs', async () => {
    const { customers, restaurants, riders } = await c.actors({ customers: 2, restaurants: 2, riders: 2 });
    const { body: order } = await c.place(customers[0]!, restaurants[0]!);
    expectError(await c.call('GET', `/api/orders/${order.id}`, customers[1]!.token), 403);
    expectError(await c.call('GET', `/api/orders/${order.id}/track`, customers[1]!.token), 403);
    expectError(await c.call('GET', `/api/orders/${order.id}`, restaurants[1]!.token), 403);
    expectError(await c.status(order, 'CANCELLED', customers[1]!), 403);
    expectError(await c.call('POST', `/api/riders/${riders[0]!.id}/location`, riders[1]!.token, { lat: 1, lng: 1 }), 403);
    expectError(await c.call('GET', `/api/riders/${riders[0]!.id}/offers`, riders[1]!.token), 403);
    expectError(await c.call('GET', '/api/ops/delays', customers[0]!.token), 403);
    expectError(await c.call('POST', '/api/support/ask', customers[1]!.token, { order_id: order.id, question: 'where is my order?' }), 403);
  });

  it('rate limits per user with Retry-After', async () => {
    const limited = await startApp({ PING_LIMIT_PER_MINUTE: '3' });
    const l = client(limited);
    const { riders } = await l.actors({ riders: 2 });
    for (let i = 0; i < 3; i++) expect((await l.ping(riders[0]!, { lat: 1, lng: 1 })).status).toBe(200);
    const blocked = await l.ping(riders[0]!, { lat: 1, lng: 1 });
    expectError(blocked, 429, 'RATE_LIMITED');
    expect(blocked.headers['retry-after']).toBeDefined();
    expect((await l.ping(riders[1]!, { lat: 1, lng: 1 })).status).toBe(200);
    await limited.close();
  });
});

describe('order creation', () => {
  it('returns the original order for a repeated key', async () => {
    const { customers: [a, b], restaurants: [r] } = await c.actors({ customers: 2 });
    const first = await c.place(a!, r!, 'key-1');
    expect(first.status).toBe(201);
    expect(first.body).toMatchObject({ id: expect.any(String), status: 'PLACED', total: expect.any(Number) });
    const again = await c.place(a!, r!, 'key-1');
    expect(again.body).toEqual(first.body);
    expect(again.headers['idempotency-replayed']).toBe('true');
    expectError(await c.place(a!, r!, 'key-1', { items: [{ quantity: 9 }] }), 422, 'IDEMPOTENCY_KEY_REUSED');
    expect((await c.place(b!, r!, 'key-1')).body.id).not.toBe(first.body.id);
    expectError(await c.call('POST', '/api/orders', a!.token, { restaurant_id: r!.id }), 400, 'IDEMPOTENCY_KEY_REQUIRED');
  });

  it('makes one order from 20 simultaneous duplicates', async () => {
    const { customers: [customer], restaurants: [r] } = await c.actors({});
    const replies = await Promise.all(Array.from({ length: 20 }, () => c.place(customer!, r!, 'same')));
    expect(new Set(replies.map((x) => x.status))).toEqual(new Set([201]));
    expect(new Set(replies.map((x) => x.body.id)).size).toBe(1);
    const { rows } = await app.ctx.db.query('SELECT count(*)::int AS n FROM orders WHERE customer_id = $1', [customer!.id]);
    expect(rows[0].n).toBe(1);
  });

  it('prices from the menu and ignores a client price for a known item', async () => {
    const { customers: [customer], restaurants: [r] } = await c.actors({});
    const menu = (await c.call('GET', `/api/restaurants/${r!.id}/menu`)).body.items;
    const { body } = await c.place(customer!, r!, undefined, { items: [{ menu_item_id: menu[0].id, quantity: 2, price: 1 }] });
    expect(body.total).toBe(menu[0].price * 2);
  });

  it('is strict about items at a real restaurant', async () => {
    const { customers: [customer] } = await c.actors({});
    const { body: r } = await c.call('POST', '/api/auth/register', undefined, { email: `${randomUUID()}@t.local`, password: 'long-enough', name: 'Cafe', role: 'restaurant', lat: 10, lng: 10 });
    expectError(await c.place(customer!, r), 400);
    expectError(await c.place(customer!, r, undefined, { items: [{ name: 'Free lunch', price: 1 }] }), 400);
    const { body: item } = await c.call('POST', '/api/restaurants/me/menu', r.token, { name: 'Tea', price: 20.5 });
    expect((await c.place(customer!, r, undefined, { items: [{ menu_item_id: item.id, quantity: 3 }] })).body.total).toBe(61.5);
  });
});

describe('state machine', () => {
  const ALL = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'];
  const LEGAL: Record<string, string[]> = { PLACED: ['ACCEPTED', 'CANCELLED'], ACCEPTED: ['READY', 'CANCELLED'], READY: ['PICKED_UP', 'CANCELLED'], PICKED_UP: ['DELIVERED'], DELIVERED: [], CANCELLED: [] };

  it.each(ALL)('rejects every illegal move from %s', async (from) => {
    const { customers: [customer], restaurants: [r], riders: [rider] } = await c.actors({ riders: 1 });
    const { body: order } = await c.place(customer!, r!);
    const token = await c.adminToken();
    await app.ctx.db.query('UPDATE orders SET status = $2, rider_id = $3 WHERE id = $1', [order.id, from, rider!.id]);
    for (const to of ALL.filter((s) => s !== from && !LEGAL[from]!.includes(s))) {
      expectError(await c.call('POST', `/api/orders/${order.id}/status`, token, { status: to }), 409, 'INVALID_TRANSITION');
    }
    expectError(await c.call('POST', `/api/orders/${order.id}/status`, token, { status: 'EATEN' }), 400);
  });

  it('enforces who may make each move, and payment before acceptance', async () => {
    const { customers: [customer], restaurants: [r], riders: [rider] } = await c.actors({ riders: 1 });
    const { body: order } = await c.place(customer!, r!);
    expectError(await c.status(order, 'ACCEPTED', r!), 409, 'PAYMENT_REQUIRED');
    expectError(await c.status(order, 'READY', r!), 409, 'INVALID_TRANSITION');
    await c.pay(order);
    expect((await c.status(order, 'ACCEPTED', r!)).body.status).toBe('ACCEPTED');
    expectError(await c.status(order, 'READY', customer!), 403);
    expect((await c.status(order, 'READY', r!)).body.status).toBe('READY');
    expectError(await c.status(order, 'PICKED_UP', rider!), 403);
    expectError(await c.status(order, 'CANCELLED', customer!), 403);
    const { rows } = await app.ctx.db.query('SELECT to_status FROM order_events WHERE order_id = $1 ORDER BY id', [order.id]);
    expect(rows.map((e) => e.to_status)).toEqual(['PLACED', 'ACCEPTED', 'READY']);
  });
});

describe('payment webhook', () => {
  it('accepts a signed event once and only once', async () => {
    const { customers: [customer], restaurants: [r] } = await c.actors({});
    const { body: order } = await c.place(customer!, r!);
    const raw = JSON.stringify({ id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: order.id, amount: order.total } });
    const replies = await Promise.all(Array.from({ length: 10 }, () => c.webhook(raw, signature(raw))));
    expect(replies.every((x) => x.status === 200)).toBe(true);
    expect(replies.filter((x) => !x.body.duplicate)).toHaveLength(1);
    const { rows } = await app.ctx.db.query('SELECT count(*)::int AS n FROM payments WHERE order_id = $1', [order.id]);
    expect(rows[0].n).toBe(1);
    expect((await c.pay(order)).body.outcome).toBe('ALREADY_PAID');
    expect((await c.call('GET', `/api/orders/${order.id}`, customer!.token)).body).toMatchObject({ status: 'ACCEPTED', payment_status: 'PAID' });
  });

  it('rejects forged, altered, stale and malformed requests without effect', async () => {
    const { customers: [customer], restaurants: [r] } = await c.actors({});
    const { body: order } = await c.place(customer!, r!);
    const now = Math.floor(Date.now() / 1000);
    const raw = JSON.stringify({ id: 'evt_x', type: 'payment.succeeded', data: { order_id: order.id, amount: order.total } });
    expectError(await c.webhook(raw), 401, 'INVALID_SIGNATURE');
    expectError(await c.webhook(raw, 'garbage'), 401, 'INVALID_SIGNATURE');
    expectError(await c.webhook(raw, `t=${now},v1=abc`), 401, 'INVALID_SIGNATURE');
    expectError(await c.webhook(raw, signature(raw, now, 'wrong')), 401, 'INVALID_SIGNATURE');
    expectError(await c.webhook(`${raw} `, signature(raw)), 401, 'INVALID_SIGNATURE');
    expectError(await c.webhook(raw, signature(raw).replace(/t=\d+/, `t=${now - 1}`)), 401, 'INVALID_SIGNATURE');
    expectError(await c.webhook(raw, signature(raw, now - 301)), 401, 'STALE_SIGNATURE');
    expectError(await c.webhook(raw, signature(raw, now + 400)), 401, 'STALE_SIGNATURE');
    expectError(await c.webhook('{bad', signature('{bad')), 400, 'INVALID_JSON');
    expectError(await c.webhook('{}', signature('{}')), 400, 'VALIDATION_ERROR');
    expectError(await c.pay({ id: randomUUID(), total: 1 }), 404);
    const id = `evt_${randomUUID()}`;
    expectError(await c.pay(order, { id, amount: order.total - 1 }), 422, 'AMOUNT_MISMATCH');
    expect((await c.call('GET', `/api/orders/${order.id}`, customer!.token)).body.status).toBe('PLACED');
    // The failed attempt did not use up its event id.
    expect((await c.pay(order, { id })).body.outcome).toBe('APPLIED');
    expectError(await c.pay(order, { id, amount: 5 }), 409, 'EVENT_ID_REUSED');
  });

  it('marks a payment for a cancelled order for refund', async () => {
    const { customers: [customer], restaurants: [r] } = await c.actors({});
    const { body: order } = await c.place(customer!, r!);
    await c.status(order, 'CANCELLED', customer!);
    expect((await c.pay(order)).body.outcome).toBe('REFUND_PENDING');
    expect((await c.call('GET', `/api/orders/${order.id}`, customer!.token)).body).toMatchObject({ status: 'CANCELLED', payment_status: 'REFUND_PENDING' });
  });

  it('lets the mock provider pay through the same webhook', async () => {
    const { customers: [customer], restaurants: [r] } = await c.actors({});
    const { body: order } = await c.place(customer!, r!);
    expect((await c.call('POST', '/api/payments/mock/pay', customer!.token, { order_id: order.id })).body.outcome).toBe('APPLIED');
  });
});

describe('database', () => {
  it('keeps every table closed to roles other than the owner', async () => {
    const { rows } = await app.ctx.db.query("SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND NOT rowsecurity");
    expect(rows).toEqual([]);
  });
});

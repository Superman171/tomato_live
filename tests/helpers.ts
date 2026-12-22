import { createHmac, randomUUID } from 'node:crypto';
import { buildApp, type App } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import type { Point } from '../src/lib/geo.js';

// docker-compose.yml publishes these ports. CI runs its services on the standard ones.
const [PG_PORT, REDIS_PORT] = process.env.CI ? [5432, 6379] : [15432, 16379];

export const SECRET = 'whsec_aiopen_r2_test';
export const ADMIN = { email: 'admin@test.local', password: 'admin-password' };

export interface Actor { id: string; token: string; capacity?: number }
export interface Reply { status: number; body: any; headers: Record<string, unknown> }

export const backgroundErrors: unknown[] = [];

export async function startApp(overrides: Record<string, string> = {}): Promise<App> {
  const app = await buildApp(loadConfig({
    LOG_LEVEL: 'silent',
    DATABASE_URL: process.env.TEST_DATABASE_URL ?? `postgres://tomato:tomato@localhost:${PG_PORT}/tomato_test`,
    REDIS_URL: process.env.TEST_REDIS_URL ?? `redis://localhost:${REDIS_PORT}/1`,
    DATABASE_POOL_MAX: '20',
    JWT_SECRET: 'test-secret-test-secret-test-secret-test',
    PAYMENT_WEBHOOK_SECRET: SECRET,
    EVAL_ENABLED: 'true',
    ADMIN_EMAIL: ADMIN.email,
    ADMIN_PASSWORD: ADMIN.password,
    ...overrides,
  }));
  // Background work logs its failures instead of throwing, so collect them for the tests to check.
  app.log.error = ((...args: unknown[]) => { backgroundErrors.push(args); }) as typeof app.log.error;
  await app.ready();
  return app;
}

export function client(app: App) {
  const call = async (method: 'GET' | 'POST', url: string, token?: string, payload?: unknown, headers: Record<string, string> = {}): Promise<Reply> => {
    const res = await app.inject({
      method, url,
      payload: payload as object | string | undefined,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(typeof payload === 'string' ? { 'content-type': 'application/json' } : {}), ...headers },
    });
    return { status: res.statusCode, body: res.json(), headers: res.headers };
  };

  const actors = async (counts: { riders?: number; restaurants?: number; customers?: number; rider_capacity?: number }, near = somewhere()) => {
    const { body } = await call('POST', '/api/eval/actors', undefined, { riders: 0, restaurants: 1, customers: 1, near, ...counts });
    return { ...(body as { riders: Actor[]; restaurants: Actor[]; customers: Actor[] }), near };
  };

  const place = (customer: Actor, restaurant: Actor, key: string = randomUUID(), extra: object = {}) =>
    call('POST', '/api/orders', customer.token, { restaurant_id: restaurant.id, ...extra }, { 'idempotency-key': key });

  const pay = (order: { id: string; total: number }, opts: { id?: string; t?: number; secret?: string; amount?: number; type?: string } = {}) => {
    const raw = JSON.stringify({ id: opts.id ?? `evt_${randomUUID()}`, type: opts.type ?? 'payment.succeeded', data: { order_id: order.id, amount: opts.amount ?? order.total } });
    return webhook(raw, signature(raw, opts.t, opts.secret));
  };
  const webhook = (raw: string, header?: string) => call('POST', '/api/payments/webhook', undefined, raw, header ? { 'x-signature': header } : {});
  const status = (order: { id: string }, to: string, actor: Actor) => call('POST', `/api/orders/${order.id}/status`, actor.token, { status: to });
  const ping = (rider: Actor, at: Point) => call('POST', `/api/riders/${rider.id}/location`, rider.token, at);
  const offers = async (rider: Actor) => (await call('GET', `/api/riders/${rider.id}/offers`, rider.token)).body.offers as { offer_id: string; order_id: string }[];
  const accept = (rider: Actor, offerId: string) => call('POST', `/api/riders/${rider.id}/offers/${offerId}/accept`, rider.token);

  /** Places and pays; the order ends ACCEPTED. */
  const paid = async (customer: Actor, restaurant: Actor, extra: object = {}) => {
    const { body } = await place(customer, restaurant, undefined, extra);
    const res = await pay(body);
    if (res.status !== 200) throw new Error(JSON.stringify(res.body));
    return body as { id: string; total: number };
  };
  const ready = async (customer: Actor, restaurant: Actor, extra: object = {}) => {
    const order = await paid(customer, restaurant, extra);
    const res = await status(order, 'READY', restaurant);
    if (res.status !== 200) throw new Error(JSON.stringify(res.body));
    return order;
  };
  const restaurantAt = async (id: string) => (await app.ctx.db.query('SELECT lat, lng FROM restaurants WHERE id = $1', [id])).rows[0] as Point;
  const load = async (riderId: string) => (await app.ctx.db.query('SELECT load FROM riders WHERE id = $1', [riderId])).rows[0].load as number;
  const adminToken = async () => (await call('POST', '/api/auth/login', undefined, ADMIN)).body.token as string;
  /** Makes an order's live offer overdue without waiting 30 seconds. */
  const lapse = (orderId: string) =>
    app.ctx.db.query(`UPDATE offers SET expires_at = clock_timestamp() - interval '1 second' WHERE order_id = $1 AND status = 'PENDING'`, [orderId]);

  return { app, call, actors, place, pay, webhook, status, ping, offers, accept, paid, ready, restaurantAt, load, adminToken, lapse };
}
export type Client = ReturnType<typeof client>;

export function signature(raw: string, t = Math.floor(Date.now() / 1000), secret = SECRET): string {
  return `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex')}`;
}

/** A random spot far from every other test's riders. */
export const somewhere = (): Point => ({ lat: Math.random() * 120 - 60, lng: Math.random() * 340 - 170 });
export const north = (p: Point, meters: number): Point => ({ lat: p.lat + meters / 111_320, lng: p.lng });

export async function until<T>(check: () => Promise<T | null | undefined | false>, ms = 8_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('Timed out waiting');
    await new Promise((r) => setTimeout(r, 50));
  }
}

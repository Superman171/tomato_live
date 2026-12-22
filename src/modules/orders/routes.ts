import { z } from 'zod';
import type { App } from '../../app.js';
import type { Ctx } from '../../context.js';
import { badRequest, notFound } from '../../lib/errors.js';
import { errorResponses, isUuid, point } from '../../lib/schemas.js';
import { actorOf, requireRole } from '../auth/auth.js';
import { findItems, listOrders } from './repository.js';
import { presentOrder, type OrderService } from './service.js';
import { STATUSES } from './state-machine.js';

const time = z.date().nullable();
export const orderSchema = z.object({
  id: z.string(),
  status: z.enum(STATUSES),
  total: z.number().describe('Rupees'),
  currency: z.string(),
  payment_status: z.string(),
  dispatch_status: z.enum(['NOT_STARTED', 'SEARCHING', 'OFFERED', 'ASSIGNED']),
  customer_id: z.string(),
  restaurant_id: z.string(),
  rider_id: z.string().nullable(),
  batched_with: z.string().nullable(),
  items: z.array(z.object({ name: z.string(), quantity: z.number(), price: z.number() })).optional(),
  pickup: point,
  drop: point,
  promised_at: time, created_at: z.date(), accepted_at: time, ready_at: time, assigned_at: time,
  picked_up_at: time, delivered_at: time, cancelled_at: time,
});

const rename = (o: Record<string, unknown>, aliases: Record<string, string>) => {
  for (const [from, to] of Object.entries(aliases)) if (o[from] !== undefined && o[to] === undefined) o[to] = o[from];
};
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Accept common spellings of the same field, since the brief leaves this body open. */
function normaliseOrderBody(body: unknown): void {
  if (!isObject(body)) return;
  rename(body, {
    restaurantId: 'restaurant_id', delivery_location: 'drop', deliveryLocation: 'drop', dropoff: 'drop',
    drop_location: 'drop', dropLocation: 'drop', delivery: 'drop', location: 'drop',
  });
  if (isObject(body.drop)) rename(body.drop, { latitude: 'lat', longitude: 'lng', lon: 'lng' });
  if (Array.isArray(body.items)) {
    for (const item of body.items) {
      if (isObject(item)) rename(item, { menuItemId: 'menu_item_id', item_id: 'menu_item_id', id: 'menu_item_id', qty: 'quantity', unit_price: 'price' });
    }
  }
}

export function orderRoutes(app: App, ctx: Ctx, orders: OrderService): void {
  const security = [{ bearer: [] }];
  const params = z.object({ id: z.string() });

  app.post('/api/orders', {
    onRequest: requireRole('customer'),
    preValidation: async (req) => normaliseOrderBody(req.body),
    schema: {
      tags: ['orders'],
      summary: 'Place an order',
      description: 'Needs an Idempotency-Key header. Repeating a key with the same body returns the original order '
        + 'with the header Idempotency-Replayed: true. The same key with a different body returns 422. '
        + 'drop defaults to the address saved on the account. Prices come from the menu.',
      security,
      headers: z.object({ 'idempotency-key': z.string().optional() }),
      body: z.object({
        restaurant_id: z.string(),
        items: z.array(z.object({
          menu_item_id: z.string().optional(),
          name: z.string().trim().min(1).max(200).optional(),
          quantity: z.number().int().min(1).max(100).default(1),
          price: z.number().positive().max(100_000).optional().describe('Used only for test restaurants made by /api/eval/actors'),
        })).min(1).max(50).optional().describe('Optional only for test restaurants'),
        drop: point.optional(),
      }),
      response: { 201: orderSchema, ...errorResponses(400, 401, 403, 404, 422) },
    },
  }, async (req, reply) => {
    const key = req.headers['idempotency-key']?.trim();
    if (!key) throw badRequest('The Idempotency-Key header is required', 'IDEMPOTENCY_KEY_REQUIRED');
    if (key.length > 255) throw badRequest('The Idempotency-Key header is too long');
    const { order, items, replayed } = await orders.create(actorOf(req).id, key, req.body);
    if (replayed) reply.header('Idempotency-Replayed', 'true');
    return reply.code(201).send(presentOrder(order, items));
  });

  app.get('/api/orders', {
    onRequest: requireRole(),
    schema: {
      tags: ['orders'],
      summary: 'List your most recent orders',
      security,
      response: { 200: z.object({ orders: z.array(orderSchema) }), ...errorResponses(401) },
    },
  }, async (req) => {
    const actor = actorOf(req);
    const column = { customer: 'o.customer_id', restaurant: 'o.restaurant_id', rider: 'o.rider_id' }[actor.role as 'customer'];
    const list = await listOrders(
      ctx.db, `${column ? `${column} = $1` : '$1::uuid IS NOT NULL'} ORDER BY o.created_at DESC LIMIT 50`, [actor.id],
    );
    return { orders: list.map((o) => presentOrder(o)) };
  });

  app.get('/api/orders/:id', {
    onRequest: requireRole(),
    schema: {
      tags: ['orders'], summary: 'Get an order', security, params,
      response: { 200: orderSchema, ...errorResponses(401, 403, 404) },
    },
  }, async (req) => {
    const order = await orders.getFor(actorOf(req), req.params.id);
    return presentOrder(order, await findItems(ctx.db, order.id));
  });

  app.post('/api/orders/:id/status', {
    onRequest: requireRole(),
    schema: {
      tags: ['orders'],
      summary: 'Move an order to its next status',
      description: 'PLACED to ACCEPTED happens when payment succeeds. Restaurant: READY, CANCELLED until pickup. '
        + 'Assigned rider: PICKED_UP, DELIVERED. Customer: CANCELLED until READY. An illegal move returns 409 INVALID_TRANSITION. '
        + 'Repeating the current status returns 200 and changes nothing.',
      security, params,
      body: z.object({ status: z.enum(STATUSES) }),
      response: { 200: orderSchema, ...errorResponses(400, 401, 403, 404, 409) },
    },
  }, async (req) => presentOrder(await orders.changeStatus(actorOf(req), req.params.id, req.body.status)));

  const menuItem = z.object({ id: z.string(), name: z.string(), price: z.number() });

  app.get('/api/restaurants/:id/menu', {
    schema: { tags: ['restaurants'], summary: 'Get a menu', params, response: { 200: z.object({ items: z.array(menuItem) }), ...errorResponses(404) } },
  }, async (req) => {
    const { id } = req.params;
    const found = isUuid(id) && (await ctx.db.query('SELECT 1 FROM restaurants WHERE id = $1', [id])).rowCount;
    if (!found) throw notFound('Restaurant');
    const { rows } = await ctx.db.query('SELECT id, name, price_paise FROM menu_items WHERE restaurant_id = $1 ORDER BY name', [id]);
    return { items: rows.map((r) => ({ id: r.id, name: r.name, price: r.price_paise / 100 })) };
  });

  app.post('/api/restaurants/me/menu', {
    onRequest: requireRole('restaurant'),
    schema: {
      tags: ['restaurants'], summary: 'Add or reprice a menu item', security,
      body: z.object({ name: z.string().trim().min(1).max(200), price: z.number().min(0.01).max(100_000) }),
      response: { 201: menuItem, ...errorResponses(400, 401, 403) },
    },
  }, async (req, reply) => {
    const { rows } = await ctx.db.query(
      `INSERT INTO menu_items (restaurant_id, name, price_paise) VALUES ($1,$2,$3)
       ON CONFLICT (restaurant_id, name) DO UPDATE SET price_paise = EXCLUDED.price_paise RETURNING id, name, price_paise`,
      [actorOf(req).id, req.body.name, Math.round(req.body.price * 100)],
    );
    return reply.code(201).send({ id: rows[0].id, name: rows[0].name, price: rows[0].price_paise / 100 });
  });
}

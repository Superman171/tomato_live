import { z } from 'zod';
import type { App } from '../../app.js';
import type { Ctx } from '../../context.js';
import { badRequest } from '../../lib/errors.js';
import { bearer, errorResponses, point } from '../../lib/schemas.js';
import { actorOf, requireRole } from '../auth/auth.js';
import { normaliseOrderBody } from './order-body.js';
import { orderSchema, presentOrder } from './presenter.js';
import { findItems, listOrders } from './repository.js';
import type { OrderService } from './service.js';
import { STATUSES } from './state-machine.js';

export function orderRoutes(app: App, ctx: Ctx, orders: OrderService): void {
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
      security: bearer,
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
      security: bearer,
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
      tags: ['orders'], summary: 'Get an order', security: bearer, params,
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
      security: bearer, params,
      body: z.object({ status: z.enum(STATUSES) }),
      response: { 200: orderSchema, ...errorResponses(400, 401, 403, 404, 409) },
    },
  }, async (req) => presentOrder(await orders.changeStatus(actorOf(req), req.params.id, req.body.status)));
}

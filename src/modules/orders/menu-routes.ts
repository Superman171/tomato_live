import { z } from 'zod';
import type { App } from '../../app.js';
import type { Ctx } from '../../context.js';
import { notFound } from '../../lib/errors.js';
import { toPaise, toRupees } from '../../lib/money.js';
import { bearer, errorResponses, isUuid } from '../../lib/schemas.js';
import { actorOf, requireRole } from '../auth/auth.js';

export function menuRoutes(app: App, ctx: Ctx): void {
  const menuItem = z.object({ id: z.string(), name: z.string(), price: z.number() });

  app.get('/api/restaurants/:id/menu', {
    schema: { tags: ['restaurants'], summary: 'Get a menu', params: z.object({ id: z.string() }), response: { 200: z.object({ items: z.array(menuItem) }), ...errorResponses(404) } },
  }, async (req) => {
    const { id } = req.params;
    const found = isUuid(id) && (await ctx.db.query('SELECT 1 FROM restaurants WHERE id = $1', [id])).rowCount;
    if (!found) throw notFound('Restaurant');
    const { rows } = await ctx.db.query('SELECT id, name, price_paise FROM menu_items WHERE restaurant_id = $1 ORDER BY name', [id]);
    return { items: rows.map((r) => ({ id: r.id, name: r.name, price: toRupees(r.price_paise) })) };
  });

  app.post('/api/restaurants/me/menu', {
    onRequest: requireRole('restaurant'),
    schema: {
      tags: ['restaurants'], summary: 'Add or reprice a menu item', security: bearer,
      body: z.object({ name: z.string().trim().min(1).max(200), price: z.number().min(0.01).max(100_000) }),
      response: { 201: menuItem, ...errorResponses(400, 401, 403) },
    },
  }, async (req, reply) => {
    const { rows } = await ctx.db.query(
      `INSERT INTO menu_items (restaurant_id, name, price_paise) VALUES ($1,$2,$3)
       ON CONFLICT (restaurant_id, name) DO UPDATE SET price_paise = EXCLUDED.price_paise RETURNING id, name, price_paise`,
      [actorOf(req).id, req.body.name, toPaise(req.body.price)],
    );
    return reply.code(201).send({ id: rows[0].id, name: rows[0].name, price: toRupees(rows[0].price_paise) });
  });
}

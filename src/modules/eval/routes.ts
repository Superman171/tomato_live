import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { App } from '../../app.js';
import type { Ctx } from '../../context.js';
import { withTx } from '../../lib/db.js';
import { randomPointNear } from '../../lib/geo.js';
import { errorResponses, point } from '../../lib/schemas.js';
import type { Role } from '../auth/auth.js';

const SPREAD_M = 2_000;
const MENU = [['Paneer Tikka', 24900], ['Masala Dosa', 12000], ['Veg Biryani', 19900]] as const;

/** Test hook. Registered only when EVAL_ENABLED is true. */
export function evalRoutes(app: App, ctx: Ctx): void {
  const count = z.number().int().min(0).max(2_000).default(0);
  const withToken = z.object({ id: z.string(), token: z.string() });

  app.post('/api/eval/actors', {
    schema: {
      tags: ['eval'],
      summary: 'Create test riders, restaurants and customers',
      description: 'Everyone is placed within 2 km of near. Riders start online and go offline after 60 seconds without a ping. '
        + 'A rider who has sent a real ping is always preferred over one still at its starting position.',
      body: z.object({
        riders: count, restaurants: count, customers: count,
        near: point.default({ lat: 12.9716, lng: 77.5946 }),
        rider_capacity: z.number().int().min(1).max(50).default(2),
      }),
      response: {
        200: z.object({ riders: z.array(withToken.extend({ capacity: z.number() })), restaurants: z.array(withToken), customers: z.array(withToken) }),
        ...errorResponses(400),
      },
    },
  }, async (req) => {
    const { near, rider_capacity: capacity } = req.body;
    const make = (role: Role, n: number) => Array.from({ length: n }, (_, i) => ({ id: randomUUID(), role, name: `Test ${role} ${i + 1}`, at: randomPointNear(near, SPREAD_M) }));
    const riders = make('rider', req.body.riders);
    const restaurants = make('restaurant', req.body.restaurants);
    const customers = make('customer', req.body.customers);
    const all = [...riders, ...restaurants, ...customers];

    await withTx(ctx.db, async (tx) => {
      await tx.query(
        `INSERT INTO users (id, role, name, lat, lng, is_eval)
         SELECT *, true FROM unnest($1::uuid[], $2::text[], $3::text[], $4::float8[], $5::float8[])`,
        [all.map((u) => u.id), all.map((u) => u.role), all.map((u) => u.name), all.map((u) => u.at.lat), all.map((u) => u.at.lng)],
      );
      await tx.query('INSERT INTO riders (id, capacity) SELECT unnest($1::uuid[]), $2', [riders.map((r) => r.id), capacity]);
      const restaurantIds = restaurants.map((r) => r.id);
      await tx.query('INSERT INTO restaurants (id, name, lat, lng) SELECT id, name, lat, lng FROM users WHERE id = ANY($1)', [restaurantIds]);
      await tx.query(
        `INSERT INTO menu_items (restaurant_id, name, price_paise)
         SELECT r, m.name, m.price FROM unnest($1::uuid[]) r CROSS JOIN unnest($2::text[], $3::int[]) AS m(name, price)`,
        [restaurantIds, MENU.map((m) => m[0]), MENU.map((m) => m[1])],
      );
    });
    await ctx.locations.seed(riders);

    const token = (u: { id: string; role: Role }) => app.jwt.sign({ sub: u.id, role: u.role });
    return {
      riders: riders.map((r) => ({ id: r.id, token: token(r), capacity })),
      restaurants: restaurants.map((r) => ({ id: r.id, token: token(r) })),
      customers: customers.map((c) => ({ id: c.id, token: token(c) })),
    };
  });
}

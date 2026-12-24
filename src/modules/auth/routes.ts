import { z } from 'zod';
import type { App } from '../../app.js';
import type { Ctx } from '../../context.js';
import { withTx } from '../../lib/db.js';
import { badRequest, conflict, unauthorized } from '../../lib/errors.js';
import { errorResponses, lat, lng } from '../../lib/schemas.js';
import { createAccount } from './accounts.js';
import { hashPassword, verifyPassword, type Role } from './auth.js';

const credentials = {
  email: z.email().max(200).transform((e) => e.toLowerCase()),
  password: z.string().min(8).max(200),
};
const session = z.object({ id: z.string(), role: z.string(), token: z.string() });

export function authRoutes(app: App, ctx: Ctx): void {
  const limit = { rateLimit: { max: 100, timeWindow: '1 minute' } };

  app.post('/api/auth/register', {
    config: limit,
    schema: {
      tags: ['auth'],
      summary: 'Create a customer, restaurant or rider account',
      description: 'Admin accounts cannot be registered. Restaurants must send lat and lng.',
      body: z.object({
        ...credentials,
        role: z.enum(['customer', 'restaurant', 'rider']),
        name: z.string().trim().min(1).max(100),
        lat: lat.optional(),
        lng: lng.optional(),
        capacity: z.number().int().min(1).max(10).default(2),
      }),
      response: { 201: session, ...errorResponses(400, 409) },
    },
  }, async (req, reply) => {
    const b = req.body;
    if (b.role === 'restaurant' && (b.lat === undefined || b.lng === undefined)) {
      throw badRequest('A restaurant needs lat and lng');
    }
    const passwordHash = await hashPassword(b.password);
    const { password: _, ...account } = b;
    const id = await withTx(ctx.db, (tx) => createAccount(tx, { ...account, passwordHash }));
    if (!id) throw conflict('EMAIL_TAKEN', 'An account with this email already exists');
    return reply.code(201).send({ id, role: b.role, token: app.jwt.sign({ sub: id, role: b.role }) });
  });

  app.post('/api/auth/login', {
    config: limit,
    schema: {
      tags: ['auth'],
      summary: 'Exchange email and password for a token',
      body: z.object(credentials),
      response: { 200: session, ...errorResponses(400, 401) },
    },
  }, async (req) => {
    const { rows } = await ctx.db.query('SELECT id, role, password_hash FROM users WHERE email = $1', [req.body.email]);
    const user = rows[0] as { id: string; role: Role; password_hash: string | null } | undefined;
    if (!user?.password_hash || !(await verifyPassword(req.body.password, user.password_hash))) {
      throw unauthorized('Email or password is incorrect', 'INVALID_CREDENTIALS');
    }
    return { id: user.id, role: user.role, token: app.jwt.sign({ sub: user.id, role: user.role }) };
  });
}

import cors from '@fastify/cors';
import jwt from '@fastify/jwt';
import rateLimit from '@fastify/rate-limit';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import { jsonSchemaTransform } from 'fastify-type-provider-zod';
import type { App } from '../app.js';
import type { Ctx } from '../context.js';
import { AppError } from '../lib/errors.js';

/** CORS, JWT, rate limiting and the OpenAPI docs. Must run before any route is added. */
export async function registerPlugins(app: App, ctx: Ctx): Promise<void> {
  await app.register(cors, { origin: true, exposedHeaders: ['Idempotency-Replayed', 'Retry-After'] });
  // Riders send the same token every second, so checked tokens are remembered until they expire.
  await app.register(jwt, { secret: ctx.config.JWT_SECRET, sign: { algorithm: 'HS256', expiresIn: '24h' }, verify: { algorithms: ['HS256'], cache: 5_000 } });
  await app.register(rateLimit, {
    redis: ctx.redis,
    nameSpace: 'limit:',
    // After auth, so each signed-in user has their own budget even when many share one address.
    hook: 'preHandler',
    keyGenerator: (req) => req.actor?.id ?? req.ip,
    max: ctx.config.RATE_LIMIT_PER_MINUTE,
    timeWindow: '1 minute',
    skipOnError: true,
    errorResponseBuilder: (_req, c) => new AppError(429, 'RATE_LIMITED', `Too many requests. Try again in ${c.after}`),
  });
  await app.register(swagger, {
    openapi: {
      openapi: '3.1.0',
      info: {
        title: 'Tomato Live', version: '1.0.0',
        description: 'Order dispatch and live tracking. Every error has the shape {"error": {"code", "message", "details", "request_id"}}.',
      },
      components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } } },
    },
    transform: jsonSchemaTransform,
  });
  await app.register(swaggerUi, { routePrefix: '/docs' });
}

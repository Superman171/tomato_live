import cors from '@fastify/cors';
import jwt from '@fastify/jwt';
import rateLimit from '@fastify/rate-limit';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import Fastify, { LogController, type FastifyBaseLogger, type FastifyError, type FastifyInstance, type RawReplyDefaultExpression, type RawRequestDefaultExpression, type RawServerDefault } from 'fastify';
import { jsonSchemaTransform, validatorCompiler, type ZodTypeProvider } from 'fastify-type-provider-zod';
import { Redis } from 'ioredis';
import { z } from 'zod';
import type { Config } from './config.js';
import type { Ctx } from './context.js';
import { createDb, migrate } from './lib/db.js';
import { AppError } from './lib/errors.js';
import { Queue } from './lib/queue.js';
import { authRoutes, seedAdmin } from './modules/auth/routes.js';
import { Dispatcher } from './modules/dispatch/dispatcher.js';
import { OfferService } from './modules/dispatch/offers.js';
import { SurgeMap } from './modules/dispatch/surge.js';
import { seedDemoAccounts } from './modules/eval/demo.js';
import { evalRoutes } from './modules/eval/routes.js';
import { opsRoutes } from './modules/ops/routes.js';
import { orderRoutes } from './modules/orders/routes.js';
import { OrderService } from './modules/orders/service.js';
import { paymentRoutes } from './modules/payments/routes.js';
import { PaymentService } from './modules/payments/service.js';
import { LocationStore } from './modules/riders/location-store.js';
import { riderRoutes } from './modules/riders/routes.js';
import { supportRoutes } from './modules/support/routes.js';
import { OrderEvents } from './modules/tracking/events.js';
import { trackingRoutes } from './modules/tracking/routes.js';

declare module 'fastify' {
  interface FastifyInstance {
    openStreams: Set<() => void>;
    ctx: Ctx;
    dispatcher: Dispatcher;
    offers: OfferService;
  }
  interface FastifyRequest {
    rawBody?: Buffer;
  }
}

export type App = FastifyInstance<RawServerDefault, RawRequestDefaultExpression, RawReplyDefaultExpression, FastifyBaseLogger, ZodTypeProvider>;

const CODES: Record<number, string> = { 400: 'BAD_REQUEST', 404: 'NOT_FOUND', 413: 'BODY_TOO_LARGE', 415: 'UNSUPPORTED_MEDIA_TYPE', 429: 'RATE_LIMITED' };

export async function buildApp(config: Config): Promise<App> {
  const app: App = Fastify({
    trustProxy: true,
    bodyLimit: 256 * 1024,
    logger: {
      level: config.LOG_LEVEL,
      // Tokens may arrive in the tracking URL, so queries are never logged.
      serializers: { req: (req) => ({ method: req.method, url: req.url?.split('?')[0], id: req.id }) },
    },
    logController: new LogController({ disableRequestLogging: true }),
  }).withTypeProvider<ZodTypeProvider>();

  const db = createDb(config);
  db.on('error', (err) => app.log.error({ err }, 'idle database connection failed'));
  // While Redis is unreachable, commands fail after 2 seconds instead of holding requests open.
  const redis = new Redis(config.REDIS_URL, { maxRetriesPerRequest: 2, commandTimeout: 2_000 });
  const sub = redis.duplicate({ maxRetriesPerRequest: null });
  for (const client of [redis, sub]) client.on('error', (err) => app.log.error({ err: err.message }, 'redis error'));

  await migrate(db);
  if (config.ADMIN_EMAIL && config.ADMIN_PASSWORD) await seedAdmin(db, config.ADMIN_EMAIL, config.ADMIN_PASSWORD);
  if (config.EVAL_ENABLED) await seedDemoAccounts(db);

  const ctx: Ctx = {
    config, db, redis, log: app.log,
    queue: new Queue(db, app.log, config.IDLE_POLL_SECONDS),
    locations: new LocationStore(redis, config.RIDER_OFFLINE_SECONDS),
    events: new OrderEvents(redis, sub, app.log),
  };
  const orders = new OrderService(ctx);
  const offers = new OfferService(ctx);
  const surge = new SurgeMap(ctx);
  const dispatcher = new Dispatcher(ctx, offers, surge);
  const payments = new PaymentService(ctx, orders);

  app.decorate('openStreams', new Set<() => void>());
  app.decorate('ctx', ctx);
  app.decorate('dispatcher', dispatcher);
  app.decorate('offers', offers);
  app.decorateRequest('actor', null);
  app.setValidatorCompiler(validatorCompiler);
  // Response schemas document the API. Handlers are typed against them, so they are not re-checked at runtime.
  app.setSerializerCompiler(() => (data) => JSON.stringify(data));

  // Keep the exact bytes for the webhook signature, and allow an empty body on any route.
  app.removeAllContentTypeParsers();
  app.addContentTypeParser('*', { parseAs: 'buffer' }, (req, body, done) => {
    const raw = body as Buffer;
    req.rawBody = raw;
    if (raw.length === 0) return done(null, undefined);
    try {
      done(null, JSON.parse(raw.toString('utf8')));
    } catch {
      // The webhook answers for its own body, after it has checked the signature.
      if (req.routeOptions.url === '/api/payments/webhook') return done(null, undefined);
      done(new AppError(400, 'INVALID_JSON', 'The request body is not valid JSON'));
    }
  });

  app.setErrorHandler((err: FastifyError | AppError, req, reply) => {
    let status = err.statusCode ?? 500;
    let code = CODES[status] ?? 'REQUEST_FAILED';
    let message = err.message;
    let details: unknown[] = [];
    if (err instanceof AppError) {
      ({ code, details } = err);
    } else if ('validation' in err && err.validation) {
      status = 400;
      code = 'VALIDATION_ERROR';
      message = 'The request is not valid';
      details = err.validation.map((v) => ({ path: v.instancePath.replace(/^\//, '').replaceAll('/', '.'), message: v.message }));
    } else if (status >= 500) {
      req.log.error({ err, url: req.url.split('?')[0] }, 'request failed');
      status = 500;
      code = 'INTERNAL_ERROR';
      message = 'Something went wrong';
    }
    return reply.code(status).send({ error: { code, message, details, request_id: req.id } });
  });
  app.setNotFoundHandler((req, reply) =>
    reply.code(404).send({ error: { code: 'NOT_FOUND', message: `No route for ${req.method} ${req.url.split('?')[0]}`, details: [], request_id: req.id } }));

  await app.register(cors, { origin: true, exposedHeaders: ['Idempotency-Replayed', 'Retry-After'] });
  await app.register(jwt, { secret: config.JWT_SECRET, sign: { algorithm: 'HS256', expiresIn: '24h' }, verify: { algorithms: ['HS256'] } });
  await app.register(rateLimit, {
    redis,
    nameSpace: 'limit:',
    // After auth, so each signed-in user has their own budget even when many share one address.
    hook: 'preHandler',
    keyGenerator: (req) => req.actor?.id ?? req.ip,
    max: config.RATE_LIMIT_PER_MINUTE,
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

  authRoutes(app, ctx);
  orderRoutes(app, ctx, orders);
  trackingRoutes(app, ctx, orders);
  paymentRoutes(app, ctx, orders, payments);
  riderRoutes(app, ctx, offers);
  supportRoutes(app, ctx, orders);
  opsRoutes(app, ctx, surge);
  if (config.EVAL_ENABLED) evalRoutes(app, ctx);

  app.get('/openapi.json', { schema: { hide: true } }, () => app.swagger());
  app.get('/', { schema: { hide: true } }, (_req, reply) => reply.redirect('/docs'));
  app.get('/health', {
    config: { rateLimit: false },
    schema: { tags: ['health'], summary: 'Checks Postgres and Redis', response: { 200: z.object({ status: z.literal('ok') }) } },
  }, async () => {
    await Promise.all([db.query('SELECT 1'), redis.ping()]);
    return { status: 'ok' as const };
  });

  app.addHook('onReady', async () => {
    await ctx.queue.start({
      'dispatch-order': async ({ orderId }) => void (await dispatcher.dispatch(orderId)),
      'expire-offer': ({ offerId }) => offers.expire(offerId),
      'rider-available': ({ riderId }) => dispatcher.riderAvailable(riderId),
    });
    dispatcher.start();
  });
  // Streams never end by themselves, so they must be closed before the server can stop.
  app.addHook('preClose', async () => {
    dispatcher.stop();
    for (const close of [...app.openStreams]) close();
  });
  app.addHook('onClose', async () => {
    await ctx.queue.stop().catch((err) => app.log.error({ err }, 'queue did not stop cleanly'));
    redis.disconnect();
    sub.disconnect();
    await db.end();
  });
  return app;
}

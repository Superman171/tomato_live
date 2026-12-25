import Fastify, { LogController, type FastifyBaseLogger, type FastifyInstance, type RawReplyDefaultExpression, type RawRequestDefaultExpression, type RawServerDefault } from 'fastify';
import { validatorCompiler, type ZodTypeProvider } from 'fastify-type-provider-zod';
import { Redis } from 'ioredis';
import type { Config } from './config.js';
import type { Ctx } from './context.js';
import { acceptJsonBodies } from './http/body.js';
import { useErrorFormat } from './http/errors.js';
import { registerPlugins } from './http/plugins.js';
import { systemRoutes } from './http/system-routes.js';
import { createDb, migrate } from './lib/db.js';
import { Queue } from './lib/queue.js';
import { seedAdmin } from './modules/auth/accounts.js';
import { authRoutes } from './modules/auth/routes.js';
import { Dispatcher } from './modules/dispatch/dispatcher.js';
import { OfferService } from './modules/dispatch/offers.js';
import { SurgeMap } from './modules/dispatch/surge.js';
import { seedDemoAccounts } from './modules/eval/demo.js';
import { evalRoutes } from './modules/eval/routes.js';
import { opsRoutes } from './modules/ops/routes.js';
import { menuRoutes } from './modules/orders/menu-routes.js';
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

  acceptJsonBodies(app);
  useErrorFormat(app);
  await registerPlugins(app, ctx);

  authRoutes(app, ctx);
  orderRoutes(app, ctx, orders);
  menuRoutes(app, ctx);
  trackingRoutes(app, ctx, orders);
  paymentRoutes(app, ctx, orders, payments);
  riderRoutes(app, ctx, offers);
  supportRoutes(app, ctx, orders);
  opsRoutes(app, ctx, offers, surge);
  if (config.EVAL_ENABLED) evalRoutes(app, ctx);
  systemRoutes(app, ctx);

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
    for (const close of [...app.openStreams]) close();
    await dispatcher.stop();
  });
  app.addHook('onClose', async () => {
    await ctx.queue.stop().catch((err) => app.log.error({ err }, 'queue did not stop cleanly'));
    redis.disconnect();
    sub.disconnect();
    await db.end();
  });
  return app;
}

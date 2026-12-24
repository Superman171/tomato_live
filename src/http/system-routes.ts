import { z } from 'zod';
import type { App } from '../app.js';
import type { Ctx } from '../context.js';

export function systemRoutes(app: App, ctx: Ctx): void {
  app.get('/openapi.json', { schema: { hide: true } }, () => app.swagger());
  app.get('/', { schema: { hide: true } }, (_req, reply) => reply.redirect('/docs'));
  app.get('/health', {
    config: { rateLimit: false },
    schema: { tags: ['health'], summary: 'Checks Postgres and Redis', response: { 200: z.object({ status: z.literal('ok') }) } },
  }, async () => {
    await Promise.all([ctx.db.query('SELECT 1'), ctx.redis.ping()]);
    return { status: 'ok' as const };
  });
}

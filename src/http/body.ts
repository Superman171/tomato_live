import type { App } from '../app.js';
import { AppError } from '../lib/errors.js';

/** Keeps the exact bytes for the webhook signature, and allows an empty body on any route. */
export function acceptJsonBodies(app: App): void {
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
}

import type { FastifyError } from 'fastify';
import type { App } from '../app.js';
import { AppError } from '../lib/errors.js';

const CODES: Record<number, string> = { 400: 'BAD_REQUEST', 404: 'NOT_FOUND', 413: 'BODY_TOO_LARGE', 415: 'UNSUPPORTED_MEDIA_TYPE', 429: 'RATE_LIMITED' };

/** Every failure leaves the server as {"error": {"code", "message", "details", "request_id"}}. */
export function useErrorFormat(app: App): void {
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
}

import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { App } from '../../app.js';
import type { Ctx } from '../../context.js';
import { forbidden } from '../../lib/errors.js';
import { toRupees } from '../../lib/money.js';
import { bearer, errorResponses } from '../../lib/schemas.js';
import { actorOf, requireRole } from '../auth/auth.js';
import type { OrderService } from '../orders/service.js';
import { webhookEvent, type PaymentService } from './service.js';
import { sign } from './signature.js';

const result = z.object({ received: z.literal(true), duplicate: z.boolean(), outcome: z.string() });

export function paymentRoutes(app: App, ctx: Ctx, orders: OrderService, payments: PaymentService): void {
  app.post('/api/payments/webhook', {
    // The signature must be checked before anything about the body is judged, so validation runs in the handler.
    attachValidation: true,
    config: { rateLimit: false },
    schema: {
      tags: ['payments'],
      summary: 'Payment provider webhook',
      description: 'Header `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`. '
        + 'Signatures older than 5 minutes are rejected. A repeated event id returns 200 with duplicate true and changes nothing.',
      headers: z.object({ 'x-signature': z.string().optional() }),
      body: webhookEvent,
      response: { 200: result, ...errorResponses(400, 401, 404, 409, 422) },
    },
  }, (req) => {
    const header = req.raw.headers['x-signature'];
    return payments.handleWebhook(req.rawBody ?? Buffer.alloc(0), Array.isArray(header) ? header[0] : header);
  });

  app.post('/api/payments/mock/pay', {
    onRequest: requireRole('customer', 'admin'),
    schema: {
      tags: ['payments'],
      summary: 'Mock provider: pay for an order',
      description: 'Plays the payment provider. It signs a payment.succeeded event and sends it through the public webhook.',
      security: bearer,
      body: z.object({ order_id: z.string() }),
      response: { 200: result, ...errorResponses(400, 401, 403, 404) },
    },
  }, async (req, reply) => {
    const actor = actorOf(req);
    const order = await orders.getFor(actor, req.body.order_id);
    if (actor.role === 'customer' && order.customerId !== actor.id) throw forbidden();
    const body = JSON.stringify({
      id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: order.id, amount: toRupees(order.totalPaise) },
    });
    const res = await app.inject({
      method: 'POST', url: '/api/payments/webhook', payload: body,
      headers: { 'content-type': 'application/json', 'x-signature': sign(ctx.config.PAYMENT_WEBHOOK_SECRET, body) },
    });
    return reply.code(res.statusCode as 200).send(res.json());
  });
}

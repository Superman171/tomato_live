import { z } from 'zod';
import { toRupees } from '../../lib/money.js';
import { point } from '../../lib/schemas.js';
import type { Order, OrderItem } from './repository.js';
import { STATUSES } from './state-machine.js';

const time = z.date().nullable();
/** The order as the API documents it. presentOrder builds it. */
export const orderSchema = z.object({
  id: z.string(),
  status: z.enum(STATUSES),
  total: z.number().describe('Rupees'),
  currency: z.string(),
  payment_status: z.string(),
  dispatch_status: z.enum(['NOT_STARTED', 'SEARCHING', 'OFFERED', 'ASSIGNED']),
  customer_id: z.string(),
  restaurant_id: z.string(),
  rider_id: z.string().nullable(),
  batched_with: z.string().nullable(),
  items: z.array(z.object({ name: z.string(), quantity: z.number(), price: z.number() })).optional(),
  pickup: point,
  drop: point,
  promised_at: time, created_at: z.date(), accepted_at: time, ready_at: time, assigned_at: time,
  picked_up_at: time, delivered_at: time, cancelled_at: time,
});

export function presentOrder(order: Order, items?: OrderItem[]) {
  return {
    id: order.id,
    status: order.status,
    total: toRupees(order.totalPaise),
    currency: 'INR',
    payment_status: order.paymentStatus,
    dispatch_status: order.dispatchStatus,
    customer_id: order.customerId,
    restaurant_id: order.restaurantId,
    rider_id: order.riderId,
    batched_with: order.batchedWith,
    ...(items ? { items } : {}),
    pickup: order.pickup,
    drop: order.drop,
    promised_at: order.promisedAt,
    created_at: order.createdAt,
    accepted_at: order.acceptedAt,
    ready_at: order.readyAt,
    assigned_at: order.assignedAt,
    picked_up_at: order.pickedUpAt,
    delivered_at: order.deliveredAt,
    cancelled_at: order.cancelledAt,
  };
}

import type { Ctx } from '../../context.js';
import type { Order } from '../orders/repository.js';
import { etaSeconds } from '../tracking/eta.js';
import { delayReports } from './delay.js';

/**
 * Read-only tools over one order. The order is fixed by the server after the access check, so no
 * tool takes an id and no question can point one at somebody else's order.
 */
export const TOOLS = {
  get_order_status: 'Current status of the order, payment state, and whether a rider is assigned.',
  get_eta: 'Estimated minutes until delivery, and the promised delivery time.',
  get_delay_reason: 'Whether the order is late, by how many minutes, and the recorded reason.',
} as const;
export type ToolName = keyof typeof TOOLS;
export const isTool = (name: string): name is ToolName => name in TOOLS;

/** Runs every tool at once, so an answer is built from one consistent snapshot. */
export async function runTools(ctx: Ctx, order: Order) {
  const [get_eta, get_delay_reason] = await Promise.all([eta(ctx, order), delayReason(ctx, order)]);
  return { get_order_status: orderStatus(order), get_eta, get_delay_reason } satisfies Record<ToolName, unknown>;
}

const orderStatus = (order: Order) => ({ status: order.status, payment_status: order.paymentStatus, rider_assigned: order.riderId !== null });

async function eta(ctx: Ctx, order: Order) {
  const rider = order.riderId ? await ctx.locations.position(order.riderId) : null;
  const seconds = etaSeconds(order, rider);
  return { eta_seconds: seconds, eta_minutes: seconds === null ? null : Math.ceil(seconds / 60), promised_at: order.promisedAt };
}

async function delayReason(ctx: Ctx, order: Order) {
  const report = (await delayReports(ctx, [order])).get(order.id)!;
  return { late: report.late, reason: report.reason, minutes_late: report.minutesLate };
}

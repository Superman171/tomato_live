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

export async function runTool(ctx: Ctx, order: Order, name: ToolName): Promise<Record<string, unknown>> {
  switch (name) {
    case 'get_order_status':
      return { status: order.status, payment_status: order.paymentStatus, rider_assigned: order.riderId !== null };
    case 'get_eta': {
      const rider = order.riderId ? await ctx.locations.position(order.riderId) : null;
      const eta = etaSeconds(order, rider);
      return { eta_seconds: eta, eta_minutes: eta === null ? null : Math.ceil(eta / 60), promised_at: order.promisedAt };
    }
    case 'get_delay_reason': {
      const report = (await delayReports(ctx, [order])).get(order.id)!;
      return { late: report.late, reason: report.reason, minutes_late: report.minutesLate };
    }
  }
}

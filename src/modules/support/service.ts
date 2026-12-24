import type { Ctx } from '../../context.js';
import type { Order } from '../orders/repository.js';
import type { OrderStatus } from '../orders/state-machine.js';
import { isGrounded, templateAnswer, type Facts } from './answers.js';
import type { DelayReason } from './delay.js';
import { askModel } from './model.js';
import { runTools, TOOLS, type ToolName } from './tools.js';

export interface SupportAnswer {
  answer: string;
  order_id: string;
  order_status: OrderStatus;
  eta_seconds: number | null;
  late: boolean;
  delay_reason: DelayReason;
  tools_used: ToolName[];
  source: 'model' | 'template';
}

export class SupportService {
  constructor(private readonly ctx: Ctx) {}

  async ask(order: Order, question: string): Promise<SupportAnswer> {
    const names = Object.keys(TOOLS) as ToolName[];
    const results = await runTools(this.ctx, order);
    const { get_order_status: status, get_eta: eta, get_delay_reason: delay } = results;
    const facts: Facts = {
      status: status.status, riderAssigned: status.rider_assigned,
      etaSeconds: eta.eta_seconds, etaMinutes: eta.eta_minutes,
      late: delay.late, reason: delay.reason, minutesLate: delay.minutes_late,
    };

    const model = await askModel(this.ctx.config, question, results).catch((err) => {
      this.ctx.log.warn({ err }, 'support model failed, using the template');
      return null;
    });
    const usable = model && model.used.includes('get_order_status') && isGrounded(model.text, facts);
    if (model && !usable) this.ctx.log.warn('support model reply was not grounded, using the template');
    return {
      answer: usable ? model.text : templateAnswer(question, facts),
      order_id: order.id,
      order_status: facts.status,
      eta_seconds: facts.etaSeconds,
      late: facts.late,
      delay_reason: facts.reason,
      tools_used: usable ? model.used : names,
      source: usable ? 'model' : 'template',
    };
  }
}

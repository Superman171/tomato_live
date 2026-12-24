import type { OrderStatus } from '../orders/state-machine.js';
import type { DelayReason } from './delay.js';

/** What the tools returned about the order. An answer may state nothing else. */
export interface Facts {
  status: OrderStatus;
  riderAssigned: boolean;
  etaSeconds: number | null;
  etaMinutes: number | null;
  late: boolean;
  reason: DelayReason;
  minutesLate: number;
}

const STATUS_TEXT: Record<OrderStatus, string> = {
  PLACED: 'has been placed and is waiting for payment to be confirmed',
  ACCEPTED: 'has been accepted and the restaurant is preparing it',
  READY: 'is ready at the restaurant',
  PICKED_UP: 'has been picked up and is on its way to you',
  DELIVERED: 'has been delivered',
  CANCELLED: 'has been cancelled',
};

const REASON_TEXT: Record<DelayReason, string> = {
  NOT_LATE: 'It is not running late.',
  PAYMENT_PENDING: 'It is held up because the payment has not been confirmed yet.',
  RESTAURANT_SLOW: 'It is late because the restaurant is taking longer than expected to prepare it.',
  NO_RIDER_AVAILABLE: 'It is late because no rider was free nearby when the food was ready.',
  RIDERS_DECLINED: 'It is late because the riders we offered it to did not accept it.',
  RIDER_OFFLINE: "It is late and we have lost contact with the rider's phone.",
  RIDER_SLOW_TO_PICKUP: 'It is late because the rider took longer than expected to reach the restaurant.',
  SLOW_TRANSIT: 'It is late because the trip to you is taking longer than expected.',
};

/** Phrases that claim a state, mapped to the only statuses in which they are true. */
const CLAIMS: [RegExp, OrderStatus[]][] = [
  [/\b(has|have|was|were|is|been|already|got)\s+(been\s+|already\s+|successfully\s+)*delivered\b/i, ['DELIVERED']],
  [/\b(on (its|the) way|picked[ _]up|en route|out for delivery|in transit)\b/i, ['PICKED_UP', 'DELIVERED']],
  [/\bcancel+ed\b/i, ['CANCELLED']],
  [/\b(being prepared|preparing)\b/i, ['ACCEPTED']],
  [/\b(is|food is|now) ready\b/i, ['READY']],
];

/** True when the model's text claims nothing the tools did not return. */
export function isGrounded(text: string, facts: Facts): boolean {
  if (CLAIMS.some(([pattern, statuses]) => pattern.test(text) && !statuses.includes(facts.status))) return false;
  if (!facts.late && /\b(is|running|be) (late|delayed)\b/i.test(text) && !/\bnot\b/i.test(text)) return false;
  const allowed = new Set([facts.etaMinutes, facts.minutesLate].filter((n) => n !== null).map(String));
  return (text.match(/\d+/g) ?? []).every((n) => allowed.has(n));
}

export function templateAnswer(question: string, facts: Facts): string {
  let text = `Your order ${STATUS_TEXT[facts.status]}`;
  if (facts.status === 'READY') text += facts.riderAssigned ? ', and a rider is on the way to collect it' : ', and we are finding a rider for it';
  text += '.';
  const final = facts.status === 'DELIVERED' || facts.status === 'CANCELLED';
  if (!final && facts.status !== 'PLACED' && facts.etaMinutes !== null) {
    text += ` It should reach you in about ${facts.etaMinutes} minute${facts.etaMinutes === 1 ? '' : 's'}.`;
  }
  const asksWhy = /\b(why|late|delay|long|slow|taking|when)\b/i.test(question);
  if (facts.status !== 'CANCELLED' && (facts.late || asksWhy)) text += ` ${REASON_TEXT[facts.reason]}`;
  return text;
}

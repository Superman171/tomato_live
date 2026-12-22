import type { Role } from '../auth/auth.js';

export const STATUSES = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] as const;
export type OrderStatus = (typeof STATUSES)[number];

/** from -> to -> roles that may do it. Anything absent is illegal. Admin may do any legal move. */
const TRANSITIONS: Record<OrderStatus, Partial<Record<OrderStatus, Role[]>>> = {
  // ACCEPTED additionally needs a completed payment, which the order service checks.
  PLACED: { ACCEPTED: ['restaurant'], CANCELLED: ['customer', 'restaurant'] },
  ACCEPTED: { READY: ['restaurant'], CANCELLED: ['customer', 'restaurant'] },
  READY: { PICKED_UP: ['rider'], CANCELLED: ['restaurant'] },
  PICKED_UP: { DELIVERED: ['rider'] },
  DELIVERED: {},
  CANCELLED: {},
};

export const isLegal = (from: OrderStatus, to: OrderStatus) => TRANSITIONS[from][to] !== undefined;

export const mayMove = (role: Role, from: OrderStatus, to: OrderStatus) =>
  role === 'admin' || (TRANSITIONS[from][to]?.includes(role) ?? false);

/** Could this role ever have set this status? Decides who gets a no-op 200 for a repeated request. */
export const maySet = (role: Role, to: OrderStatus) =>
  role === 'admin' || STATUSES.some((from) => TRANSITIONS[from][to]?.includes(role));

export const isFinal = (s: OrderStatus) => s === 'DELIVERED' || s === 'CANCELLED';

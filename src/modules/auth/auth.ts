import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import type { FastifyRequest } from 'fastify';
import { forbidden, unauthorized } from '../../lib/errors.js';

export type Role = 'customer' | 'restaurant' | 'rider' | 'admin';
export interface Actor {
  id: string;
  role: Role;
}

declare module '@fastify/jwt' {
  interface FastifyJWT {
    payload: { sub: string; role: Role };
    user: { sub: string; role: Role };
  }
}
declare module 'fastify' {
  interface FastifyRequest {
    actor: Actor | null;
  }
}

/** Route guard. Runs before body validation, so 401 and 403 always win over 400. */
export function requireRole(...roles: Role[]) {
  return async (req: FastifyRequest) => {
    try {
      const { sub, role } = await req.jwtVerify<{ sub: string; role: Role }>();
      req.actor = { id: sub, role };
    } catch {
      throw unauthorized('A valid bearer token is required');
    }
    if (roles.length > 0 && !roles.includes(req.actor.role)) {
      throw forbidden(`This action needs one of these roles: ${roles.join(', ')}`);
    }
  };
}

export function actorOf(req: FastifyRequest): Actor {
  if (!req.actor) throw unauthorized();
  return req.actor;
}

const scryptAsync = promisify(scrypt) as (pw: string, salt: Buffer, len: number) => Promise<Buffer>;

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  return `${salt.toString('hex')}:${(await scryptAsync(password, salt, 32)).toString('hex')}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [salt = '', hash = ''] = stored.split(':');
  return timingSafeEqual(await scryptAsync(password, Buffer.from(salt, 'hex'), 32), Buffer.from(hash, 'hex'));
}

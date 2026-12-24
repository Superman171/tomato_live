import type { Db, Queryable } from '../../lib/db.js';
import { hashPassword, type Role } from './auth.js';

export interface NewAccount {
  role: Role;
  email: string;
  passwordHash: string;
  name: string;
  lat?: number;
  lng?: number;
  /** Riders only. */
  capacity?: number;
  isEval?: boolean;
}

/** Adds a user and the row its role needs. Returns the new id, or null when the email is taken. */
export async function createAccount(tx: Queryable, a: NewAccount): Promise<string | null> {
  const { rows } = await tx.query(
    `INSERT INTO users (role, email, password_hash, name, lat, lng, is_eval) VALUES ($1,$2,$3,$4,$5,$6,$7)
     ON CONFLICT (email) DO NOTHING RETURNING id`,
    [a.role, a.email, a.passwordHash, a.name, a.lat, a.lng, a.isEval ?? false],
  );
  if (!rows[0]) return null;
  const id: string = rows[0].id;
  if (a.role === 'restaurant') {
    await tx.query('INSERT INTO restaurants (id, name, lat, lng) VALUES ($1,$2,$3,$4)', [id, a.name, a.lat, a.lng]);
  }
  if (a.role === 'rider') await tx.query('INSERT INTO riders (id, capacity) VALUES ($1,$2)', [id, a.capacity ?? 2]);
  return id;
}

export async function seedAdmin(db: Db, email: string, password: string): Promise<void> {
  await db.query(
    `INSERT INTO users (role, email, password_hash, name) VALUES ('admin', $1, $2, 'Admin')
     ON CONFLICT (email) DO UPDATE SET password_hash = EXCLUDED.password_hash WHERE users.role = 'admin'`,
    [email.toLowerCase(), await hashPassword(password)],
  );
}

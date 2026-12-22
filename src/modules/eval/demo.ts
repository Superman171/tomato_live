import { withTx, type Db } from '../../lib/db.js';
import { hashPassword, type Role } from '../auth/auth.js';
import { MENU } from './menu.js';

/** Published in the README on purpose, so anyone can try a test deployment. */
export const DEMO_PASSWORD = 'tomato-demo';
const ACCOUNTS: { email: string; role: Role; name: string; lat: number; lng: number }[] = [
  { email: 'customer@tomato.test', role: 'customer', name: 'Demo Customer', lat: 12.9758, lng: 77.6033 },
  { email: 'restaurant@tomato.test', role: 'restaurant', name: 'Demo Restaurant', lat: 12.9716, lng: 77.5946 },
  { email: 'rider@tomato.test', role: 'rider', name: 'Demo Rider', lat: 12.9698, lng: 77.5921 },
  { email: 'admin@tomato.test', role: 'admin', name: 'Demo Admin', lat: 12.9716, lng: 77.5946 },
];

/** Creates one test login per role. Called on boot only when EVAL_ENABLED is true. Safe to repeat. */
export async function seedDemoAccounts(db: Db): Promise<void> {
  const passwordHash = await hashPassword(DEMO_PASSWORD);
  await withTx(db, async (tx) => {
    for (const a of ACCOUNTS) {
      const { rows } = await tx.query(
        `INSERT INTO users (role, email, password_hash, name, lat, lng, is_eval) VALUES ($1,$2,$3,$4,$5,$6,true)
         ON CONFLICT (email) DO NOTHING RETURNING id`,
        [a.role, a.email, passwordHash, a.name, a.lat, a.lng],
      );
      if (!rows[0]) continue;
      const id: string = rows[0].id;
      if (a.role === 'rider') await tx.query('INSERT INTO riders (id, capacity) VALUES ($1, 2)', [id]);
      if (a.role === 'restaurant') {
        await tx.query('INSERT INTO restaurants (id, name, lat, lng) VALUES ($1,$2,$3,$4)', [id, a.name, a.lat, a.lng]);
        for (const [name, price] of MENU) {
          await tx.query('INSERT INTO menu_items (restaurant_id, name, price_paise) VALUES ($1,$2,$3)', [id, name, price]);
        }
      }
    }
  });
}

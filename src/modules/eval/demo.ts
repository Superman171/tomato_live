import { withTx, type Db } from '../../lib/db.js';
import { createAccount } from '../auth/accounts.js';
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
    for (const account of ACCOUNTS) {
      const id = await createAccount(tx, { ...account, passwordHash, isEval: true });
      if (!id || account.role !== 'restaurant') continue;
      for (const [name, price] of MENU) {
        await tx.query('INSERT INTO menu_items (restaurant_id, name, price_paise) VALUES ($1,$2,$3)', [id, name, price]);
      }
    }
  });
}

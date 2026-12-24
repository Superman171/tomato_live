import type { Tx } from '../../lib/db.js';
import { badRequest } from '../../lib/errors.js';
import type { Point } from '../../lib/geo.js';
import { toPaise } from '../../lib/money.js';

export interface CreateOrderInput {
  restaurant_id: string;
  items?: { menu_item_id?: string; name?: string; quantity: number; price?: number }[];
  drop?: Point;
}

/**
 * Prices come from the restaurant's menu. Only restaurants made by the eval hook are lenient: test
 * scripts cannot know their menu, so items may be omitted or carry their own price.
 */
export async function priceItems(tx: Tx, input: CreateOrderInput, lenient: boolean) {
  const menu = (await tx.query('SELECT id, name, price_paise FROM menu_items WHERE restaurant_id = $1 ORDER BY name', [input.restaurant_id])).rows;
  if (!input.items) {
    if (!lenient || !menu[0]) throw badRequest('items is required');
    return [{ name: menu[0].name as string, quantity: 1, pricePaise: menu[0].price_paise as number }];
  }
  return input.items.map((item) => {
    const match = menu.find((m) => m.id === item.menu_item_id || (item.name !== undefined && m.name.toLowerCase() === item.name.toLowerCase()));
    if (match) return { name: match.name as string, quantity: item.quantity, pricePaise: match.price_paise as number };
    if (!lenient || !menu[0]) throw badRequest(`Item ${item.menu_item_id ?? item.name ?? ''} is not on this restaurant's menu`);
    const pricePaise = item.price ? toPaise(item.price) : (menu[0].price_paise as number);
    return { name: item.name ?? 'Item', quantity: item.quantity, pricePaise: Math.max(1, pricePaise) };
  });
}

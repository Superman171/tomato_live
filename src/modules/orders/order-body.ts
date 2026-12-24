const rename = (o: Record<string, unknown>, aliases: Record<string, string>) => {
  for (const [from, to] of Object.entries(aliases)) if (o[from] !== undefined && o[to] === undefined) o[to] = o[from];
};
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Accept common spellings of the same field, since the brief leaves this body open. */
export function normaliseOrderBody(body: unknown): void {
  if (!isObject(body)) return;
  rename(body, {
    restaurantId: 'restaurant_id', delivery_location: 'drop', deliveryLocation: 'drop', dropoff: 'drop',
    drop_location: 'drop', dropLocation: 'drop', delivery: 'drop', location: 'drop',
  });
  if (isObject(body.drop)) rename(body.drop, { latitude: 'lat', longitude: 'lng', lon: 'lng' });
  if (Array.isArray(body.items)) {
    for (const item of body.items) {
      if (isObject(item)) rename(item, { menuItemId: 'menu_item_id', item_id: 'menu_item_id', id: 'menu_item_id', qty: 'quantity', unit_price: 'price' });
    }
  }
}

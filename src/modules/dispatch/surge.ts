import type { Ctx } from '../../context.js';
import type { Point } from '../../lib/geo.js';

/** Grid cell size in degrees, about 2.2 km. */
const CELL = 0.02;
const SURGE_RATIO = 1.5;
const cellOf = (p: Point) => `${Math.floor(p.lat / CELL)}:${Math.floor(p.lng / CELL)}`;

export interface SurgeCell {
  center: Point;
  waiting_orders: number;
  free_slots: number;
  ratio: number;
  surge: boolean;
}

/** Waiting orders against free rider slots, per area. Refreshed by the dispatch sweep. */
export class SurgeMap {
  private cells = new Map<string, SurgeCell>();

  constructor(private readonly ctx: Ctx) {}

  isSurging(p: Point): boolean {
    return this.cells.get(cellOf(p))?.surge ?? false;
  }

  list(): SurgeCell[] {
    return [...this.cells.values()].sort((a, b) => b.ratio - a.ratio);
  }

  async refresh(): Promise<void> {
    const waiting = (await this.ctx.db.query(
      `SELECT r.lat, r.lng, count(*)::int AS n FROM orders o JOIN restaurants r ON r.id = o.restaurant_id
       WHERE o.status = 'READY' AND o.rider_id IS NULL GROUP BY r.id`,
    )).rows as (Point & { n: number })[];
    const cells = new Map<string, SurgeCell>();
    if (waiting.length > 0) {
      const at = (p: Point) => {
        const key = cellOf(p);
        const center = { lat: (Math.floor(p.lat / CELL) + 0.5) * CELL, lng: (Math.floor(p.lng / CELL) + 0.5) * CELL };
        const cell = cells.get(key) ?? { center, waiting_orders: 0, free_slots: 0, ratio: 0, surge: false };
        cells.set(key, cell);
        return cell;
      };
      for (const w of waiting) at(w).waiting_orders += w.n;
      const online = await this.ctx.locations.online();
      const { rows } = await this.ctx.db.query('SELECT id, capacity - load AS free FROM riders WHERE id = ANY($1)', [online.map((r) => r.id)]);
      const free = new Map(rows.map((r) => [r.id as string, r.free as number]));
      for (const r of online) at(r.at).free_slots += free.get(r.id) ?? 0;
      for (const c of cells.values()) {
        c.ratio = c.waiting_orders / Math.max(1, c.free_slots);
        c.surge = c.waiting_orders >= 3 && c.ratio >= SURGE_RATIO;
      }
    }
    this.cells = cells;
  }
}

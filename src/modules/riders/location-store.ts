import type { Redis } from 'ioredis';
import type { Point } from '../../lib/geo.js';

const GEO = 'riders:geo';
const SEEN = 'riders:seen';
const riderKey = (id: string) => `rider:${id}`;
export const riderChannel = (id: string) => `rider:${id}:location`;

/**
 * One ping = one atomic script. It overwrites the rider's single entry in each structure, so memory
 * grows with riders, not with pings. Speed is a moving average kept for the ETA.
 * Returns 1 when the rider was offline before this ping.
 */
const PING = `
local lat, lng, now = tonumber(ARGV[2]), tonumber(ARGV[3]), tonumber(ARGV[4])
local prev = redis.call('HMGET', KEYS[3], 'lat', 'lng', 'ts', 'speed', 'src')
local speed = tonumber(prev[4] or '') or -1
if prev[1] and prev[5] == 'ping' then
  local hours = (now - tonumber(prev[3])) / 3600000
  if hours > 0.0002 and hours < 0.02 then
    local dy = (lat - tonumber(prev[1])) * 111.32
    local dx = (lng - tonumber(prev[2])) * 111.32 * math.cos(math.rad(lat))
    local current = math.sqrt(dx * dx + dy * dy) / hours
    if speed < 0 then speed = current else speed = speed * 0.7 + current * 0.3 end
  end
end
redis.call('GEOADD', KEYS[1], lng, lat, ARGV[1])
redis.call('ZADD', KEYS[2], now, ARGV[1])
redis.call('HSET', KEYS[3], 'lat', ARGV[2], 'lng', ARGV[3], 'ts', ARGV[4], 'speed', tostring(speed), 'src', 'ping')
redis.call('EXPIRE', KEYS[3], 86400)
redis.call('PUBLISH', ARGV[6], cjson.encode({lat = lat, lng = lng, ts = now, speed = speed}))
if not prev[3] or now - tonumber(prev[3]) > tonumber(ARGV[5]) then return 1 end
return 0
`;

const SWEEP = `
local silent = redis.call('ZRANGEBYSCORE', KEYS[2], '-inf', ARGV[1], 'LIMIT', 0, 1000)
if #silent > 0 then
  redis.call('ZREM', KEYS[2], unpack(silent))
  redis.call('ZREM', KEYS[1], unpack(silent))
end
return silent
`;

export interface RiderPosition extends Point {
  /** Unix milliseconds of the last ping. */
  ts: number;
  /** Smoothed speed in km/h, or -1 when unknown. */
  speed: number;
}

export interface NearbyRider {
  id: string;
  distanceM: number;
  /** False for a test rider still at its seeded position that has never sent a ping. */
  pinged: boolean;
}

export class LocationStore {
  private readonly offlineMs: number;

  constructor(private readonly redis: Redis, offlineSeconds: number) {
    this.offlineMs = offlineSeconds * 1000;
  }

  async ping(riderId: string, p: Point): Promise<{ cameOnline: boolean }> {
    const result = await this.redis.eval(
      PING, 3, GEO, SEEN, riderKey(riderId),
      riderId, p.lat, p.lng, Date.now(), this.offlineMs, riderChannel(riderId),
    );
    return { cameOnline: result === 1 };
  }

  async seed(riders: { id: string; at: Point }[]): Promise<void> {
    const now = Date.now();
    const pipe = this.redis.pipeline();
    for (const { id, at } of riders) {
      pipe.geoadd(GEO, at.lng, at.lat, id);
      pipe.zadd(SEEN, now, id);
      pipe.hset(riderKey(id), { lat: at.lat, lng: at.lng, ts: now, speed: -1, src: 'seed' });
      pipe.expire(riderKey(id), 86400);
    }
    const results = await pipe.exec();
    const failed = results?.find(([err]) => err);
    if (failed?.[0]) throw failed[0];
  }

  /** Online riders within the radius, nearest first. Silence is checked here, so the cutoff is exact. */
  async nearby(center: Point, radiusM: number, count: number): Promise<NearbyRider[]> {
    const hits = (await this.redis.geosearch(
      GEO, 'FROMLONLAT', center.lng, center.lat, 'BYRADIUS', radiusM, 'm', 'ASC', 'COUNT', count, 'WITHDIST',
    )) as [string, string][];
    if (hits.length === 0) return [];
    const pipe = this.redis.pipeline();
    for (const [id] of hits) pipe.hmget(riderKey(id), 'ts', 'src');
    const meta = (await pipe.exec()) ?? [];
    const cutoff = Date.now() - this.offlineMs;
    return hits.flatMap(([id, dist], i) => {
      const [ts, src] = (meta[i]?.[1] ?? []) as (string | null)[];
      if (!ts || Number(ts) < cutoff) return [];
      return [{ id, distanceM: Number(dist), pinged: src === 'ping' }];
    });
  }

  async position(riderId: string): Promise<RiderPosition | null> {
    return (await this.positions([riderId])).get(riderId) ?? null;
  }

  async positions(riderIds: string[]): Promise<Map<string, RiderPosition>> {
    const found = new Map<string, RiderPosition>();
    if (riderIds.length === 0) return found;
    const pipe = this.redis.pipeline();
    for (const id of riderIds) pipe.hmget(riderKey(id), 'lat', 'lng', 'ts', 'speed');
    const rows = (await pipe.exec()) ?? [];
    riderIds.forEach((id, i) => {
      const [lat, lng, ts, speed] = (rows[i]?.[1] ?? []) as (string | null)[];
      if (lat && lng && ts) found.set(id, { lat: Number(lat), lng: Number(lng), ts: Number(ts), speed: Number(speed ?? -1) });
    });
    return found;
  }

  isOnline(position: RiderPosition | null): boolean {
    return position !== null && Date.now() - position.ts <= this.offlineMs;
  }

  /** Every online rider with a position, for the surge view. */
  async online(): Promise<{ id: string; at: Point }[]> {
    const ids = await this.redis.zrangebyscore(SEEN, Date.now() - this.offlineMs, '+inf');
    if (ids.length === 0) return [];
    const points = await this.redis.geopos(GEO, ...ids);
    return ids.flatMap((id, i) => {
      const p = points[i];
      return p ? [{ id, at: { lng: Number(p[0]), lat: Number(p[1]) } }] : [];
    });
  }

  /** Drops silent riders from the index and returns who went offline. */
  async sweepOffline(): Promise<string[]> {
    return (await this.redis.eval(SWEEP, 2, GEO, SEEN, Date.now() - this.offlineMs - 1)) as string[];
  }
}

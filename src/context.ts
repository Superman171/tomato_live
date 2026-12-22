import type { FastifyBaseLogger } from 'fastify';
import type { Redis } from 'ioredis';
import type { Config } from './config.js';
import type { Db } from './lib/db.js';
import type { Queue } from './lib/queue.js';
import type { LocationStore } from './modules/riders/location-store.js';
import type { OrderEvents } from './modules/tracking/events.js';

/** Shared infrastructure handed to every module. */
export interface Ctx {
  config: Config;
  db: Db;
  redis: Redis;
  queue: Queue;
  locations: LocationStore;
  events: OrderEvents;
  log: FastifyBaseLogger;
}

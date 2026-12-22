import type { FastifyBaseLogger } from 'fastify';
import type { Redis } from 'ioredis';

export const orderChannel = (id: string) => `order:${id}`;
type Listener = (message: string) => void;

/**
 * Pub/sub fan-out. Each process holds one Redis subscriber connection and shares it between all of
 * its open streams, so any API instance can serve any customer.
 */
export class OrderEvents {
  private readonly listeners = new Map<string, Set<Listener>>();

  constructor(private readonly pub: Redis, private readonly sub: Redis, private readonly log: FastifyBaseLogger) {
    sub.on('message', (channel: string, message: string) => {
      for (const listener of this.listeners.get(channel) ?? []) listener(message);
    });
  }

  /** Tell subscribers that an order changed. They re-read it, so a lost message costs freshness, not truth. */
  orderChanged(orderId: string): void {
    this.pub.publish(orderChannel(orderId), 'changed').catch((err) => this.log.warn({ err, orderId }, 'publish failed'));
  }

  async subscribe(channel: string, listener: Listener): Promise<() => void> {
    const existing = this.listeners.get(channel);
    const set = existing ?? new Set<Listener>();
    set.add(listener);
    this.listeners.set(channel, set);
    // Always sent, even when another stream has the channel: it resolves only once delivery is active.
    await this.sub.subscribe(channel);
    return () => {
      set.delete(listener);
      if (set.size === 0 && this.listeners.get(channel) === set) {
        this.listeners.delete(channel);
        this.sub.unsubscribe(channel).catch(() => {});
      }
    };
  }
}

import type { FastifyBaseLogger } from 'fastify';
import { PgBoss } from 'pg-boss';
import type { Db, Queryable } from './db.js';

export interface Jobs {
  'dispatch-order': { orderId: string };
  'expire-offer': { offerId: string };
  'rider-available': { riderId: string };
}
type JobName = keyof Jobs;
type Handler<K extends JobName> = (data: Jobs[K]) => Promise<void>;
type Handlers = { [K in JobName]: Handler<K> };
const NAMES: JobName[] = ['dispatch-order', 'expire-offer', 'rider-available'];

const adapter = (q: Queryable) => ({
  executeSql: async (text: string, values?: unknown[]) => q.query(text, values as unknown[]),
});

/**
 * Durable job queue stored in Postgres. `send` can join the caller's transaction, so a status change
 * and the job it triggers commit together or not at all.
 */
export class Queue {
  private readonly boss: PgBoss;
  private readonly workers = new Map<JobName, string>();

  /**
   * Every send is followed by `wake`, so polling is only a backstop and can be slow. That matters on
   * free hosting, where an idle app polling every second would use up the monthly data allowance.
   */
  constructor(db: Db, private readonly log: FastifyBaseLogger, private readonly pollSeconds: number) {
    this.boss = new PgBoss({ db: adapter(db), schedule: false });
    this.boss.on('error', (err) => log.error({ err }, 'queue error'));
  }

  async start(handlers: Handlers): Promise<void> {
    await this.boss.start();
    const open = async <K extends JobName>(name: K) => {
      await this.boss.createQueue(name, { retryLimit: 3, retryDelay: 1, deleteAfterSeconds: 3600 });
      await this.listen(name, handlers[name]);
    };
    for (const name of NAMES) await open(name);
  }

  private async listen<K extends JobName>(name: K, handler: Handler<K>): Promise<void> {
    const id = await this.boss.work<Jobs[K]>(
      name,
      { batchSize: 10, pollingIntervalSeconds: this.pollSeconds, burstWhenBatchFull: true },
      async (jobs) => {
        // One failing job must not fail its batch. The dispatch sweep picks up whatever is missed here.
        await Promise.all(jobs.map((job) => handler(job.data).catch((err) => this.log.error({ err, name, data: job.data }, 'job failed'))));
      },
    );
    this.workers.set(name, id);
  }

  async send<K extends JobName>(name: K, data: Jobs[K], opts: { tx?: Queryable; delaySeconds?: number } = {}): Promise<void> {
    await this.boss.send(name, data, {
      ...(opts.delaySeconds ? { startAfter: opts.delaySeconds } : {}),
      ...(opts.tx ? { db: adapter(opts.tx) } : {}),
    });
  }

  /** Run a job that has just been committed, instead of waiting for the next poll. */
  wake(name: JobName): void {
    const id = this.workers.get(name);
    if (id) this.boss.notifyWorker(id);
  }

  stop(): Promise<void> {
    return this.boss.stop({ graceful: true, timeout: 5_000 });
  }
}

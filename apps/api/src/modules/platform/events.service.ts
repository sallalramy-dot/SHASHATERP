import {
  Inject,
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';
import { sql } from 'kysely';
import { APP_CONFIG, AppConfig } from '../../config/config';
import { DATABASE, Database } from '../../database/database';

export interface BusinessEvent {
  id: string;
  seq: string;
  company_id: string;
  event_type: string;
  aggregate_type: string;
  aggregate_id: string;
  payload: Record<string, unknown>;
  occurred_at: Date;
}
export type EventHandler = (e: BusinessEvent) => Promise<void> | void;

/** Event types the modules emit today, with what they mean. */
export const EVENT_CATALOGUE: Record<string, string> = {
  'employee.hired': 'An employee record became active',
  'goods_issue.posted': 'Stock was issued from a warehouse',
  'goods_receipt.posted': 'Goods were received against a purchase order',
  'goods_receipt.returned': 'Received goods were returned to the supplier',
  'journal.posted': 'A journal was posted to the general ledger',
  'payroll_run.posted': 'A payroll run was posted',
  'project.budget_approved': 'A project budget was approved',
  'project.created': 'A project was created',
  'project.milestone_achieved': 'A project milestone was achieved',
  'project.status_changed': 'A project changed status',
  'purchase_order.cancelled': 'A purchase order was cancelled',
  'purchase_order.issued': 'A purchase order was issued to the supplier',
  'rma.completed': 'A return (RMA) was completed',
  'stock.transferred': 'Stock moved between locations',
  'stock_adjustment.posted': 'A stock adjustment was posted',
  'vendor_bill.posted': 'A supplier bill was posted',
  'work_order.completed': 'A maintenance work order was completed',
};

const MAX_ATTEMPTS = 10;

/**
 * Business event feed on the transactional outbox (domain_events).
 *
 * Pull: integrations read `/platform/events?after=<seq>` and keep their own
 * cursor; nothing leaves the ERP unless a caller with the right permission
 * asks for it.
 *
 * Push: modules (and later the MES link or assistant triggers) register an
 * in-process handler with `subscribe`. With EVENT_DISPATCH_ENABLED=true the
 * dispatcher delivers each unpublished event once all handlers succeed, and
 * retries with a cap otherwise.
 */
@Injectable()
export class EventsService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(EventsService.name);
  private readonly handlers: { pattern: string; handler: EventHandler }[] = [];
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(
    @Inject(DATABASE) private readonly db: Database,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  onApplicationBootstrap() {
    if (!this.config.EVENT_DISPATCH_ENABLED) return;
    this.timer = setInterval(() => void this.dispatch(), 5_000);
    this.logger.log('Event dispatcher on');
  }

  onApplicationShutdown() {
    if (this.timer) clearInterval(this.timer);
  }

  /** Register a handler for an event type, a prefix ("project.*") or "*". */
  subscribe(pattern: string, handler: EventHandler) {
    this.handlers.push({ pattern, handler });
  }

  private matches(pattern: string, type: string) {
    if (pattern === '*') return true;
    if (pattern.endsWith('.*')) return type.startsWith(pattern.slice(0, -1));
    return pattern === type;
  }

  /** One dispatcher pass. Returns the number of events published. */
  async dispatch(batch = 100): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    let published = 0;
    try {
      await this.db.transaction().execute(async (trx) => {
        const rows = await trx
          .selectFrom('domain_events')
          .selectAll()
          .where('published_at', 'is', null)
          .where('attempts', '<', MAX_ATTEMPTS)
          .orderBy('seq')
          .limit(batch)
          .forUpdate()
          .skipLocked()
          .execute();
        for (const row of rows) {
          const event = row as unknown as BusinessEvent;
          try {
            for (const h of this.handlers)
              if (this.matches(h.pattern, row.event_type)) await h.handler(event);
            await trx
              .updateTable('domain_events')
              .set({ published_at: sql`now()`, attempts: sql`attempts + 1`, last_error: null })
              .where('id', '=', row.id)
              .execute();
            published++;
          } catch (e) {
            await trx
              .updateTable('domain_events')
              .set({
                attempts: sql`attempts + 1`,
                last_error: String((e as Error).message).slice(0, 1000),
              })
              .where('id', '=', row.id)
              .execute();
            this.logger.warn(`Event ${row.event_type} ${row.id} failed: ${(e as Error).message}`);
          }
        }
      });
    } finally {
      this.running = false;
    }
    return published;
  }

  /** Events of one company after a cursor, oldest first. */
  async feed(companyId: string, f: { after?: string; types?: string[]; limit: number }) {
    let q = this.db
      .selectFrom('domain_events')
      .select([
        'seq',
        'id',
        'event_type',
        'aggregate_type',
        'aggregate_id',
        'payload',
        'occurred_at',
      ])
      .where('company_id', '=', companyId)
      .orderBy('seq')
      .limit(f.limit);
    if (f.after) q = q.where('seq', '>', f.after);
    if (f.types?.length) q = q.where('event_type', 'in', f.types);
    const events = await q.execute();
    return { events, next: events.at(-1)?.seq ?? f.after ?? null };
  }
}

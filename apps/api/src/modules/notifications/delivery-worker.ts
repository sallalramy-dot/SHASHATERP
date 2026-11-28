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
import { EMAIL_SENDER, EmailSender } from './email-sender';
import { NotificationsService } from './notifications.service';

const MAX_ATTEMPTS = 5;

/**
 * Sends queued notification emails. Several API instances can run it at
 * once: rows are claimed with FOR UPDATE SKIP LOCKED. Failures retry with
 * exponential backoff, then stop at MAX_ATTEMPTS.
 *
 * ASSUMPTION: an in-process poller is enough for Phase 1 volumes. When
 * background work grows (reports, integrations) this moves to a queue worker
 * (BullMQ on Azure Cache for Redis), as planned in the blueprint.
 */
@Injectable()
export class DeliveryWorker implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(DeliveryWorker.name);
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(
    @Inject(DATABASE) private readonly db: Database,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(EMAIL_SENDER) private readonly email: EmailSender,
    private readonly notifications: NotificationsService,
  ) {}

  onApplicationBootstrap() {
    if (!this.config.NOTIFICATION_WORKER_ENABLED) return;
    this.timer = setInterval(() => void this.tick(), 5000);
  }

  onApplicationShutdown() {
    if (this.timer) clearInterval(this.timer);
  }

  /** Process one batch. Returns the number of deliveries attempted. */
  async tick(batchSize = 20): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    try {
      return await this.db.transaction().execute(async (trx) => {
        const due = await trx
          .selectFrom('notification_deliveries as d')
          .innerJoin('notifications as n', 'n.id', 'd.notification_id')
          .select(['d.id', 'd.recipient', 'd.attempts', 'n.title', 'n.body', 'n.link'])
          .where('d.status', '=', 'pending')
          .where('d.channel', '=', 'email')
          .where('d.next_attempt_at', '<=', new Date())
          .orderBy('d.next_attempt_at')
          .limit(batchSize)
          .forUpdate('d')
          .skipLocked()
          .execute();

        for (const d of due) {
          try {
            const link = this.notifications.absoluteLink(d.link);
            await this.email.send({
              to: d.recipient,
              subject: `[SHASHAT ERP] ${d.title}`,
              text: [d.body, link ? `Open: ${link}` : null].filter(Boolean).join('\n\n'),
            });
            await trx
              .updateTable('notification_deliveries')
              .set({ status: 'sent', sent_at: new Date(), attempts: d.attempts + 1 })
              .where('id', '=', d.id)
              .execute();
          } catch (err) {
            const attempts = d.attempts + 1;
            const message = err instanceof Error ? err.message : String(err);
            this.logger.warn(`Email to ${d.recipient} failed (attempt ${attempts}): ${message}`);
            await trx
              .updateTable('notification_deliveries')
              .set({
                attempts,
                last_error: message.slice(0, 1000),
                status: attempts >= MAX_ATTEMPTS ? 'failed' : 'pending',
                next_attempt_at: sql`now() + make_interval(secs => ${30 * 2 ** attempts})`,
              })
              .where('id', '=', d.id)
              .execute();
          }
        }
        return due.length;
      });
    } finally {
      this.running = false;
    }
  }
}

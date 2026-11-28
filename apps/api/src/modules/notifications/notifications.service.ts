import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import type { Kysely } from 'kysely';
import { APP_CONFIG, AppConfig } from '../../config/config';
import { DATABASE, Database } from '../../database/database';
import type { DB } from '../../database/schema';

export interface NotifyInput {
  userIds: string[];
  companyId: string | null;
  type: string;
  title: string;
  body?: string;
  /** Path in the web app, e.g. /approvals/<id>. */
  link?: string;
  data?: Record<string, unknown>;
  email?: boolean;
}

@Injectable()
export class NotificationsService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /**
   * Creates in-app notifications and queues emails. Pass the business
   * transaction so notifications only exist if the change commits. Emails
   * are sent later by the delivery worker (outbox pattern).
   */
  async notify(executor: Kysely<DB>, input: NotifyInput): Promise<void> {
    const userIds = [...new Set(input.userIds)];
    if (!userIds.length) return;
    const users = await executor
      .selectFrom('users')
      .select(['id', 'email'])
      .where('id', 'in', userIds)
      .where('status', '=', 'active')
      .execute();
    if (!users.length) return;

    const rows = await executor
      .insertInto('notifications')
      .values(
        users.map((u) => ({
          user_id: u.id,
          company_id: input.companyId,
          type: input.type,
          title: input.title,
          body: input.body ?? null,
          link: input.link ?? null,
          data: JSON.stringify(input.data ?? {}),
        })),
      )
      .returning(['id', 'user_id'])
      .execute();

    if (input.email !== false) {
      const emailOf = new Map(users.map((u) => [u.id, u.email]));
      await executor
        .insertInto('notification_deliveries')
        .values(
          rows.map((r) => ({
            notification_id: r.id,
            channel: 'email' as const,
            recipient: emailOf.get(r.user_id)!,
          })),
        )
        .execute();
    }
  }

  list(userId: string, unreadOnly: boolean, limit: number) {
    let q = this.db
      .selectFrom('notifications')
      .selectAll()
      .where('user_id', '=', userId)
      .orderBy('created_at', 'desc')
      .limit(limit);
    if (unreadOnly) q = q.where('read_at', 'is', null);
    return q.execute();
  }

  async unreadCount(userId: string): Promise<number> {
    const row = await this.db
      .selectFrom('notifications')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('user_id', '=', userId)
      .where('read_at', 'is', null)
      .executeTakeFirstOrThrow();
    return Number(row.n);
  }

  async markRead(userId: string, id: string) {
    const res = await this.db
      .updateTable('notifications')
      .set({ read_at: new Date() })
      .where('id', '=', id)
      .where('user_id', '=', userId)
      .where('read_at', 'is', null)
      .executeTakeFirst();
    if (res.numUpdatedRows === 0n) {
      const exists = await this.db
        .selectFrom('notifications')
        .select('id')
        .where('id', '=', id)
        .where('user_id', '=', userId)
        .executeTakeFirst();
      if (!exists) throw new NotFoundException('Notification not found');
    }
  }

  async markAllRead(userId: string) {
    await this.db
      .updateTable('notifications')
      .set({ read_at: new Date() })
      .where('user_id', '=', userId)
      .where('read_at', 'is', null)
      .execute();
  }

  absoluteLink(link: string | null): string | null {
    return link ? new URL(link, this.config.WEB_BASE_URL).toString() : null;
  }
}

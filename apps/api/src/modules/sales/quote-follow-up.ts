import { sql, type Kysely } from 'kysely';
import type { DB } from '../../database/schema';

export interface QuoteFollowUp {
  id: string;
  number: string;
  revision: number;
  project_name: string;
  sent_on: string;
  day: 7 | 14;
  /** The salesperson (else whoever made the quote); on day 14 also their line manager. */
  userIds: string[];
}

const DAY = 86_400_000;

/**
 * Quote follow-up (CRM-2): a quote still out with the customer 7 and 14 days
 * after it was sent reminds its salesperson; on day 14 their line manager
 * hears too. Each reminder is due once per quote (follow_up_7_at,
 * follow_up_14_at). It is marked done but stays silent when a follow-up was
 * already logged on the deal since the quote went out (or since the day-7
 * reminder). A quote found past day 14 with no day-7 reminder gets only the
 * day-14 one.
 */
export async function dueQuoteFollowUps(
  trx: Kysely<DB>,
  companyId: string,
  now = new Date(),
): Promise<{ due: QuoteFollowUp[]; skipped: number }> {
  const due: QuoteFollowUp[] = [];
  let skipped = 0;
  for (const day of [14, 7] as const) {
    const rows = await trx
      .updateTable('quotations as q')
      .set(
        day === 14
          ? { follow_up_14_at: now, follow_up_7_at: sql<Date>`COALESCE(q.follow_up_7_at, ${now})` }
          : { follow_up_7_at: now },
      )
      .where('q.company_id', '=', companyId)
      .where('q.status', '=', 'sent')
      .where(day === 14 ? 'q.follow_up_14_at' : 'q.follow_up_7_at', 'is', null)
      .where('q.sent_at', '<=', new Date(now.getTime() - day * DAY))
      .returning([
        'q.id',
        'q.number',
        'q.revision',
        'q.project_name',
        'q.tender_id',
        'q.customer_id',
        'q.salesperson_id',
        'q.created_by',
        'q.sent_at',
        // The day-7 mark as it was before this update (null when it is set just now).
        sql<Date | null>`(SELECT p.follow_up_7_at FROM quotations p WHERE p.id = q.id)`.as(
          'previous_7',
        ),
      ])
      .execute();
    for (const r of rows) {
      const since = day === 14 && r.previous_7 ? r.previous_7 : r.sent_at!;
      const logged = await trx
        .selectFrom('crm_activities')
        .select('id')
        .where('company_id', '=', companyId)
        .where('created_at', '>', since)
        .where((eb) =>
          r.tender_id
            ? eb('tender_id', '=', r.tender_id)
            : eb.and([eb('customer_id', '=', r.customer_id), eb('tender_id', 'is', null)]),
        )
        .executeTakeFirst();
      if (logged) {
        skipped++;
        continue;
      }
      const owner = r.salesperson_id ?? r.created_by;
      if (!owner) {
        skipped++;
        continue;
      }
      const userIds = [owner];
      if (day === 14) {
        const m = await trx
          .selectFrom('users')
          .select('manager_id')
          .where('id', '=', owner)
          .executeTakeFirst();
        if (m?.manager_id && m.manager_id !== owner) userIds.push(m.manager_id);
      }
      due.push({
        id: r.id,
        number: r.number,
        revision: r.revision,
        project_name: r.project_name,
        sent_on: r.sent_at!.toISOString().slice(0, 10),
        day,
        userIds,
      });
    }
  }
  return { due, skipped };
}

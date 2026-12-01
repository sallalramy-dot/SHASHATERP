import { Kysely, PostgresDialect } from 'kysely';
import { Pool, types } from 'pg';
import type { DB } from './schema';

// Return bigint (int8) as string: ids and counters must not lose precision.
types.setTypeParser(types.builtins.INT8, (v) => v);
// Calendar dates (quote date, PO date...) stay 'YYYY-MM-DD' strings, never shifted by time zone.
types.setTypeParser(types.builtins.DATE, (v) => v);

export const DATABASE = Symbol('DATABASE');
export type Database = Kysely<DB>;

/**
 * Sessions run in the business time zone, so CURRENT_DATE (the default date of
 * invoices, bills, orders...) is the UAE date, not UTC: after 20:00 UTC it is
 * already the next day in Dubai.
 */
const TIME_ZONE = process.env.APP_TIME_ZONE ?? 'Asia/Dubai';

export function createDatabase(url: string, poolMax = 10): Database {
  return new Kysely<DB>({
    dialect: new PostgresDialect({
      pool: new Pool({ connectionString: url, max: poolMax, options: `-c timezone=${TIME_ZONE}` }),
    }),
  });
}

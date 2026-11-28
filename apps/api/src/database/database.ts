import { Kysely, PostgresDialect } from 'kysely';
import { Pool, types } from 'pg';
import type { DB } from './schema';

// Return bigint (int8) as string: ids and counters must not lose precision.
types.setTypeParser(types.builtins.INT8, (v) => v);
// Calendar dates (quote date, PO date...) stay 'YYYY-MM-DD' strings, never shifted by time zone.
types.setTypeParser(types.builtins.DATE, (v) => v);

export const DATABASE = Symbol('DATABASE');
export type Database = Kysely<DB>;

export function createDatabase(url: string, poolMax = 10): Database {
  return new Kysely<DB>({
    dialect: new PostgresDialect({ pool: new Pool({ connectionString: url, max: poolMax }) }),
  });
}

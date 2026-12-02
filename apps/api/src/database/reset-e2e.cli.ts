import { Client } from 'pg';

/**
 * Empty the browser-test database before a run (creating it if needed).
 * Refuses any database whose name does not end in "_e2e", so it can never
 * wipe a real one by mistake.
 */
async function main() {
  const url = new URL(process.env.DATABASE_URL ?? '');
  const name = url.pathname.replace(/^\//, '');
  if (!/^[a-z0-9_]+_e2e$/.test(name))
    throw new Error(`Refusing to reset "${name}": only a database named *_e2e can be reset`);
  const admin = new URL(url);
  admin.pathname = '/postgres';
  const server = new Client({ connectionString: admin.toString() });
  await server.connect();
  try {
    const exists = await server.query('SELECT 1 FROM pg_database WHERE datname = $1', [name]);
    if (!exists.rowCount) await server.query(`CREATE DATABASE "${name}"`);
  } finally {
    await server.end();
  }
  const db = new Client({ connectionString: url.toString() });
  await db.connect();
  try {
    await db.query('DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;');
    await db.query('DROP SCHEMA IF EXISTS reporting CASCADE');
  } finally {
    await db.end();
  }
  console.log(`Reset ${name}.`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

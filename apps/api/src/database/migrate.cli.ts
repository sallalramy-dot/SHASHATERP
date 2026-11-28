import { loadConfig, loadDotEnv } from '../config/config';
import { createDatabase } from './database';
import { migrate } from './migrator';

async function main() {
  loadDotEnv();
  const db = createDatabase(loadConfig().DATABASE_URL, 1);
  try {
    const applied = await migrate(db);
    console.log(applied.length ? `Applied: ${applied.join(', ')}` : 'Database is up to date.');
  } finally {
    await db.destroy();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

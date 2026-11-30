import { loadConfig, loadDotEnv } from '../config/config';
import { createDatabase } from './database';
import { seed } from './seed';

async function main() {
  loadDotEnv();
  const db = createDatabase(loadConfig().DATABASE_URL, 1);
  try {
    const adminEmail = process.env.SEED_ADMIN_EMAIL ?? 'admin@shashat.local';
    const demoUsers = process.env.SEED_DEMO_USERS === 'true' || process.argv.includes('--demo');
    const result = await seed(db, {
      adminEmail,
      adminName: process.env.SEED_ADMIN_NAME,
      demoUsers,
    });
    console.log(
      `Seeded. Company ${result.companyId}, administrator ${adminEmail}${demoUsers ? ', demo users' : ''}.`,
    );
  } finally {
    await db.destroy();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

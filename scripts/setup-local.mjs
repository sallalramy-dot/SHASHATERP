#!/usr/bin/env node
// One-time local setup: env file, database, storage, email inbox, starter data.
// Safe to run again. Usage: pnpm setup:local
import { execSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const run = (cmd, opts = {}) => execSync(cmd, { stdio: 'inherit', cwd: root, ...opts });
const step = (msg) => console.log(`\n▸ ${msg}`);

step('Environment file');
let createdEnv = false;
const env = join(root, 'apps', 'api', '.env');
if (!existsSync(env)) {
  copyFileSync(join(root, 'apps', 'api', '.env.example'), env);
  const secret = randomBytes(32).toString('hex');
  writeFileSync(
    env,
    readFileSync(env, 'utf8').replace(/^DEV_AUTH_SECRET=.*$/m, `DEV_AUTH_SECRET=${secret}`),
  );
  createdEnv = true;
  console.log('  created apps/api/.env');
} else {
  console.log('  apps/api/.env already exists, left as is');
}

step('Database and email inbox (Docker)');
const skipDocker = process.argv.includes('--no-docker');
const hasDockerCli = spawnSync('docker', ['compose', 'version'], { stdio: 'ignore' }).status === 0;
const dockerRunning =
  hasDockerCli && spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0;
if (hasDockerCli && !dockerRunning && !skipDocker) {
  console.error(
    '  Docker is installed but not running. Start Docker Desktop and run `pnpm setup:local` again.\n' +
      '  (To use your own PostgreSQL instead: pnpm setup:local -- --no-docker)',
  );
  process.exit(1);
}
if (dockerRunning && !skipDocker) {
  run('docker compose up -d postgres mailpit');
  process.stdout.write('  waiting for PostgreSQL');
  for (let i = 0; i < 60; i++) {
    const ok = spawnSync(
      'docker',
      ['compose', 'exec', '-T', 'postgres', 'pg_isready', '-U', 'shashat'],
      {
        cwd: root,
        stdio: 'ignore',
      },
    );
    if (ok.status === 0) break;
    process.stdout.write('.');
    sleep(1000);
  }
  console.log(' ready');
  spawnSync(
    'docker',
    [
      'compose',
      'exec',
      '-T',
      'postgres',
      'psql',
      '-U',
      'shashat',
      '-d',
      'shashat_erp',
      '-c',
      'CREATE DATABASE shashat_erp_test',
    ],
    { cwd: root, stdio: 'ignore' },
  );
} else {
  console.log(
    '  Not using Docker. Using the PostgreSQL in DATABASE_URL (apps/api/.env).\n' +
      '  Create the databases once: createdb shashat_erp && createdb shashat_erp_test\n' +
      '  Without Mailpit, emails are printed in the API log instead (EMAIL_DRIVER=console).',
  );
  if (createdEnv)
    writeFileSync(
      env,
      readFileSync(env, 'utf8').replace(/^EMAIL_DRIVER=.*$/m, 'EMAIL_DRIVER=console'),
    );
}

step('Build shared code');
run('pnpm --filter @shashat/shared build');

step('Database tables');
run('pnpm db:migrate');

step('Starter data (SHASHAT company, roles, approval rules, demo users)');
run('pnpm --filter @shashat/api db:seed -- --demo');

console.log(`
Done. Start the ERP with:  pnpm dev

  App            http://localhost:5173
  Email inbox    http://localhost:8025
  Sign in as     admin@shashat.local (administrator)
                 sales@shashat.local (quotes, no costs), estimator@shashat.local (costing),
                 engineer@shashat.local (products & BoMs), manager@shashat.local,
                 ops@shashat.local, ceo@shashat.local (approvals)
`);

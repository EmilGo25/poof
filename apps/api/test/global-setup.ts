import { execSync } from 'node:child_process';

/**
 * E2E tests run against a dedicated `poof_test` database in the local Postgres
 * (docker-compose.yml). Non-destructive: create it if missing, apply migrations.
 * The tests delete only the rows they create.
 * In CI (POOF_TEST_DB_EXTERNAL=1) the database is a service container that already exists.
 */
export default function setup(): void {
  const url = 'postgresql://poof:poof@localhost:5433/poof_test';
  if (process.env.POOF_TEST_DB_EXTERNAL) {
    execSync('npx prisma migrate deploy', { env: { ...process.env, DATABASE_URL: url }, stdio: 'pipe' });
    return;
  }
  try {
    execSync('docker exec poof-postgres createdb -U poof poof_test', { stdio: 'pipe' });
  } catch (e) {
    if (!String((e as { stderr?: Buffer }).stderr).includes('already exists')) throw e;
  }
  execSync('npx prisma migrate deploy', { env: { ...process.env, DATABASE_URL: url }, stdio: 'pipe' });
}

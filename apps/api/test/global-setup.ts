import { execSync } from 'node:child_process';

/**
 * E2E tests run against a dedicated `poof_test` database in the local Postgres
 * (docker-compose.yml). Non-destructive: create it if missing, apply migrations.
 * The tests delete only the rows they create.
 */
export default function setup(): void {
  const url = 'postgresql://poof:poof@localhost:5433/poof_test';
  try {
    execSync('docker exec poof-postgres createdb -U poof poof_test', { stdio: 'pipe' });
  } catch (e) {
    if (!String((e as { stderr?: Buffer }).stderr).includes('already exists')) throw e;
  }
  execSync('npx prisma migrate deploy', { env: { ...process.env, DATABASE_URL: url }, stdio: 'pipe' });
}

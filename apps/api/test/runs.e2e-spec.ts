import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { event, toSse, type WorkerInvocation } from '@poof/events';
import cookieParser from 'cookie-parser';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { App } from 'supertest/types.js';
import { SESSION_COOKIE, SessionService } from '../src/auth/session.service.js';
import { GitHubService } from '../src/github/github.service.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { WORKER_CLIENT } from '../src/runs/worker.client.js';

process.env.DATABASE_URL = 'postgresql://poof:poof@localhost:5433/poof_test';
process.env.POOF_OWNER_GITHUB_LOGIN = 'owner';
process.env.POOF_HOME = mkdtempSync(join(tmpdir(), 'poof-e2e-'));

const invocations: WorkerInvocation[] = [];
let outcome: 'pr_opened' | 'no_changes' | 'failed' = 'pr_opened';

const fakeWorker = {
  async *invoke(inv: WorkerInvocation) {
    invocations.push(inv);
    yield toSse(event({ type: 'status', step: 'implementing' }));
    const split = toSse(event({ type: 'action', tool: 'Edit', summary: 'app/page.tsx' }));
    yield split.slice(0, 10); // one SSE frame split across two chunks
    yield split.slice(10);
    yield toSse(
      event({
        type: 'phase_result',
        outcome,
        summary: 'Add clear button\n\n- adds a button',
        ...(outcome === 'pr_opened' ? { pr: { number: 7, url: 'https://github.com/owner/app/pull/7' }, commitSha: 'abc' } : {}),
      }),
    );
  },
};

const fakeGitHub = {
  repoScopedToken: vi.fn(async () => 'ghs_scoped'),
  botAuthor: vi.fn(async () => ({ name: 'poof-owner[bot]', email: '1+poof-owner[bot]@users.noreply.github.com' })),
  mergePull: vi.fn(async () => 'mergedsha'),
  deleteBranch: vi.fn(async () => undefined),
  closePull: vi.fn(async () => undefined),
  getPull: vi.fn(),
  checksState: vi.fn(),
};

async function waitFor<T>(fn: () => Promise<T>, ok: (v: T) => boolean, ms = 3000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (ok(v) || Date.now() > end) return v;
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe('Runs (e2e)', () => {
  let app: INestApplication<App>;
  let cookie: string;

  beforeAll(async () => {
    const { AppModule } = await import('../src/app.module.js');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(GitHubService)
      .useValue(fakeGitHub)
      .overrideProvider(WORKER_CLIENT)
      .useValue(fakeWorker)
      .compile();
    app = moduleRef.createNestApplication();
    app.use(cookieParser());
    await app.init();
    const prisma = app.get(PrismaService);
    await prisma.project.deleteMany();
    await prisma.project.create({
      data: {
        slug: 'app',
        name: 'app',
        repoPath: 'owner/app',
        defaultBranch: 'main',
        manifest: { name: 'app', factory: { plan_gate: 'auto', verify: 'npm test' } },
        environments: { create: [{ name: 'prod', port: 3990 }, { name: 'qa', port: 3991 }] },
      },
    });
    cookie = `${SESSION_COOKIE}=${await app.get(SessionService).create({ githubUserId: 1, githubLogin: 'owner' })}`;
  });

  afterAll(async () => {
    await app.get(PrismaService).project.deleteMany();
    await app.close();
  });

  const http = () => request(app.getHttpServer());
  const getRun = (id: string) => http().get(`/runs/${id}`).set('Cookie', cookie).then((r) => r.body);

  it('runs implement → awaiting approval → merged', async () => {
    const { body: created } = await http()
      .post('/runs')
      .set('Cookie', cookie)
      .send({ projectSlug: 'app', prompt: 'add a clear-all button' })
      .expect(201);
    expect(created.branch).toMatch(/^poof\/[0-9a-f]{8}$/);

    const run = await waitFor(() => getRun(created.id), (r) => r.state === 'awaiting_code_approval');
    expect(run).toMatchObject({ state: 'awaiting_code_approval', prNumber: 7, checksState: 'pending' });
    expect(run.approvals).toEqual([expect.objectContaining({ gate: 'code', status: 'pending' })]);

    // The worker got a repo-scoped token, the manifest's verify command and the bot identity.
    expect(invocations[0]).toMatchObject({
      repo: { fullName: 'owner/app', baseBranch: 'main', token: 'ghs_scoped' },
      verify: 'npm test',
      branch: created.branch,
    });

    const merged = await http().post(`/runs/${created.id}/approve`).set('Cookie', cookie).expect(200);
    expect(merged.body).toMatchObject({ state: 'merged', mergedSha: 'mergedsha' });
    expect(fakeGitHub.mergePull).toHaveBeenCalledWith('owner/app', 7, 'Add clear button');
    expect(fakeGitHub.deleteBranch).toHaveBeenCalledWith('owner/app', created.branch);

    // Events were persisted in order, including the frame split across chunks.
    const types = (await app.get(PrismaService).runEvent.findMany({ where: { runId: created.id }, orderBy: { seq: 'asc' } })).map(
      (e) => e.type,
    );
    expect(types).toEqual(['status', 'status', 'action', 'phase_result', 'status', 'status']);
  });

  it('refuses to approve twice and supports rejecting', async () => {
    const created = await http().post('/runs').set('Cookie', cookie).send({ projectSlug: 'app', prompt: 'another change' });
    await waitFor(() => getRun(created.body.id), (r) => r.state === 'awaiting_code_approval');
    await http().post(`/runs/${created.body.id}/reject`).set('Cookie', cookie).expect(200);
    expect(fakeGitHub.closePull).toHaveBeenCalledWith('owner/app', 7);
    await http().post(`/runs/${created.body.id}/approve`).set('Cookie', cookie).expect(409);
  });

  it('records no_changes and failed outcomes', async () => {
    outcome = 'no_changes';
    const a = await http().post('/runs').set('Cookie', cookie).send({ projectSlug: 'app', prompt: 'nothing to do' });
    expect((await waitFor(() => getRun(a.body.id), (r) => r.state !== 'implementing' && r.state !== 'queued')).state).toBe('no_changes');
    outcome = 'failed';
    const b = await http().post('/runs').set('Cookie', cookie).send({ projectSlug: 'app', prompt: 'break it' });
    const failed = await waitFor(() => getRun(b.body.id), (r) => r.state === 'failed');
    expect(failed.error).toContain('Add clear button');
  });

  it('validates input and requires the owner', async () => {
    await http().post('/runs').send({ projectSlug: 'app', prompt: 'x y z' }).expect(401);
    await http().post('/runs').set('Cookie', cookie).send({ projectSlug: 'app', prompt: '' }).expect(400);
    await http().post('/runs').set('Cookie', cookie).send({ projectSlug: 'nope', prompt: 'do it' }).expect(404);
  });
});

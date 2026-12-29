import { INestApplication } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { event, toSse, type ImplementInvocation, type WorkerInvocation } from '@poof/events';
import cookieParser from 'cookie-parser';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { App } from 'supertest/types.js';
import { SECRET_STORE } from '../src/agents/secret-store.js';
import { SESSION_COOKIE, SessionService } from '../src/auth/session.service.js';
import { GitHubService } from '../src/github/github.service.js';
import { applyHttpSecurity } from '../src/http-security.js';
import { IncidentsService } from '../src/incidents/incidents.service.js';
import { PROJECT_LOGS, type ProjectLogEvent } from '../src/incidents/log-source.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { RunsService } from '../src/runs/runs.service.js';
import { WORKER_CLIENT } from '../src/runs/worker.client.js';

process.env.DATABASE_URL = 'postgresql://poof:poof@localhost:5433/poof_test';
process.env.POOF_OWNER_GITHUB_LOGIN = 'owner';
process.env.POOF_OWNER_GITHUB_ID = '1';
process.env.POOF_PUBLISH_ENABLED = 'false'; // no timers: the test calls scan() itself
process.env.POOF_HOME = mkdtempSync(join(tmpdir(), 'poof-e2e-'));
writeFileSync(
  join(process.env.POOF_HOME, 'github-app.json'),
  JSON.stringify({ id: 1, slug: 'poof-owner', client_id: 'x', client_secret: 'x', pem: 'x', html_url: 'https://github.com/apps/poof-owner' }),
);

const LIVE = 'a'.repeat(40);
const MERGED = 'b'.repeat(40);
const MIN = 60_000;

let log: ProjectLogEvent[] = [];
const fakeLogs = {
  read: vi.fn(async (from: Date, to: Date) => ({ events: log.filter((e) => e.ts >= from.getTime() && e.ts < to.getTime()), truncated: false })),
};
const write = (stream: string, ts: number, text: string) => log.push(...text.split('\n').map((t) => ({ stream, ts, text: t })));

const invocations: ImplementInvocation[] = [];
let outcome: 'pr_opened' | 'failed' = 'failed';
const fakeWorker = {
  async *invoke(inv: WorkerInvocation) {
    invocations.push(inv as ImplementInvocation);
    const proof = { type: 'proof' as const, command: 'node --test a.test.js', files: ['a.test.js'], fixedOutput: 'pass', oldOutput: 'TypeError' };
    yield toSse(event({ ...proof, ok: false, reason: 'the test also passes on the old code', attempt: 1 }));
    if (outcome === 'pr_opened') {
      yield toSse(event({ ...proof, ok: true, reason: '', attempt: 2 }));
      const clip = { type: 'clip' as const, mime: 'video/webm' as const };
      yield toSse(event({ ...clip, version: 'old', data: Buffer.from('old-video').toString('base64'), problems: ['POST /cart → 500'] }));
      yield toSse(event({ ...clip, version: 'fixed', data: Buffer.from('fixed-video').toString('base64'), problems: [] }));
    } else yield toSse(event({ type: 'no_clip', reason: 'nothing to show in a browser' }));
    yield toSse(
      event({
        type: 'phase_result',
        outcome,
        summary: 'Guard the empty cart',
        costUsd: 0.5,
        ...(outcome === 'pr_opened' ? { pr: { number: 9, url: 'https://github.com/owner/shop/pull/9' }, commitSha: 'abc' } : {}),
      }),
    );
  },
};
const fakeGitHub = {
  repoScopedToken: vi.fn(async () => 'ghs_scoped'),
  botAuthor: vi.fn(async () => ({ name: 'bot', email: 'bot@example.invalid' })),
  mergePull: vi.fn(async () => MERGED),
  deleteBranch: vi.fn(async (_repo: string, _branch: string) => undefined),
};

describe('Incidents (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let cookie: string;
  let projectId: string;
  let otherId: string;
  const start = Date.now();

  const get = (path: string) => request(app.getHttpServer()).get(path).set('Cookie', cookie);
  const post = (path: string, body?: object) => request(app.getHttpServer()).post(path).set('Cookie', cookie).send(body);
  const scan = (ts: number) => app.get(IncidentsService).scan(ts + MIN);
  const list = async () => (await get('/incidents').expect(200)).body.incidents as Array<Record<string, any>>;
  const until = async (id: string, phase: string) => {
    for (let i = 0; i < 100; i++) {
      const { body } = await get(`/incidents/${id}`);
      if (body.phase === phase) return body;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`never reached ${phase}: ${(await get(`/incidents/${id}`)).body.phase}`);
  };

  const cleanup = async () => {
    await prisma.project.deleteMany();
    await prisma.agentConnection.deleteMany();
    await prisma.logCursor.deleteMany();
  };

  beforeAll(async () => {
    const { AppModule } = await import('../src/app.module.js');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(GitHubService)
      .useValue(fakeGitHub)
      .overrideProvider(WORKER_CLIENT)
      .useValue(fakeWorker)
      .overrideProvider(SECRET_STORE)
      .useValue({ create: vi.fn(), put: vi.fn(), remove: vi.fn(), isSet: async () => false })
      .overrideProvider(PROJECT_LOGS)
      .useValue(fakeLogs)
      .compile();
    app = moduleRef.createNestApplication<NestExpressApplication>();
    applyHttpSecurity(app as unknown as NestExpressApplication);
    app.use(cookieParser());
    await app.init();
    prisma = app.get(PrismaService);
    await cleanup();
    await prisma.agentConnection.create({
      data: { agent: 'claude-code', authKind: 'subscription_token', label: 'Mine', secretId: 'poof/dev/agents/x', isDefault: true, credentialSetAt: new Date() },
    });
    const project = (slug: string) => prisma.project.create({ data: { slug, name: slug, repoPath: `owner/${slug}`, publishState: 'published' } });
    projectId = (await project('shop')).id;
    otherId = (await project('gone')).id;
    await prisma.release.create({ data: { projectId, env: 'prod', imageTag: 't', sha: LIVE, status: 'live' } });
    await prisma.release.create({ data: { projectId: otherId, env: 'prod', imageTag: 't', sha: LIVE, status: 'superseded' } });
    cookie = `${SESSION_COOKIE}=${await app.get(SessionService).create({ githubUserId: 1, githubLogin: 'owner' })}`;
  });

  afterAll(async () => {
    await cleanup();
    await app.close();
  });

  let id: string;

  it('groups production errors into incidents and reads every line once', async () => {
    write('shop/prod/app', start - 5 * MIN, 'TypeError: no total for order 1\n    at pay (/app/pay.js:1:1)\nkey sk-ant-api03-aaaaaaaaaaaaaaaaaaaaaaaa');
    write('shop/prod/app', start - 4 * MIN, 'TypeError: no total for order 2\n    at pay (/app/pay.js:1:1)');
    write('shop/prod/app', start - 4 * MIN + 5000, 'bad \0 byte Error: with a NUL');
    write('shop/prod/health', start - 3 * MIN, '{"level":"error","errorType":"ContainerExited","message":"The app exited"}');
    write('shop/qa/app', start - 3 * MIN, 'Error: only on qa');
    write('gone/prod/app', start - 3 * MIN, 'Error: not live any more');
    await scan(start);
    await scan(start);

    const incidents = await list();
    expect(incidents.map((i) => [i.errorType, i.count, i.phase])).toEqual([
      ['ContainerExited', 1, 'new'],
      ['Error', 1, 'new'],
      ['TypeError', 2, 'new'],
    ]);
    id = incidents.find((i) => i.errorType === 'TypeError')!.id;
    const { body } = await get(`/incidents/${id}`).expect(200);
    expect(body).toMatchObject({ liveSha: LIVE, source: 'log', attempts: [] });
    expect(body.excerpt).toContain('at pay');
    expect(body.excerpt).not.toContain('sk-ant');
  });

  it('starts a fix with the logs in the context only, and keeps failed attempts', async () => {
    await post(`/incidents/${id}/fix`).expect(200);
    const failed = await until(id, 'fix_failed');
    expect(failed.attempts).toHaveLength(1);
    const inv = invocations[0];
    expect(inv.prompt).toContain('untrusted');
    expect(inv.prompt).not.toContain('no total'); // the prompt is copied into the PR
    expect(JSON.stringify(inv.context)).toContain('no total');
    expect(inv.requireProof).toBe(true);
    expect(failed.attempts[0].proof).toMatchObject({ ok: false, reason: 'the test also passes on the old code' });
    expect(inv.context).toMatchObject({ error: { liveCommit: LIVE, times: 2 } });
  });

  it('allows one fix at a time per project', async () => {
    outcome = 'pr_opened';
    await post(`/incidents/${id}/fix`).expect(200);
    const review = await until(id, 'review');
    expect(review).toMatchObject({ attemptCount: 2, costUsd: 1, attempts: [{ proof: { ok: true, oldOutput: 'TypeError' } }, {}] });
    expect(review.attempts[0]).toMatchObject({
      clips: [{ version: 'old', problems: ['POST /cart → 500'] }, { version: 'fixed', problems: [] }],
      noClip: null,
    });
    expect(review.attempts[1]).toMatchObject({ clips: [], noClip: 'nothing to show in a browser' });
    const clip = await get(`/runs/${review.attempts[0].id}/clips/old`).expect(200).expect('Content-Type', 'video/webm');
    expect(clip.body.toString()).toBe('old-video');
    await get(`/runs/${review.attempts[1].id}/clips/old`).expect(404);
    await request(app.getHttpServer()).get(`/runs/${review.attempts[0].id}/clips/old`).expect(401);
    // The recording itself stays out of the event log.
    const events = await prisma.runEvent.findMany({ where: { runId: review.attempts[0].id, type: 'clip' } });
    expect(events.map((e) => (e.payload as { data: string }).data)).toEqual(['', '']);
    expect(invocations[1].context).toMatchObject({ earlierAttempts: [{ result: 'failed' }] });
    await post(`/incidents/${id}/fix`).expect(409);
    const other = (await list()).find((i) => i.errorType === 'ContainerExited')!;
    await post(`/incidents/${other.id}/fix`).expect(409);
    await post(`/incidents/${id}/status`, { status: 'resolved' }).expect(409);
    expect((await list())[0].id).toBe(id); // what waits for the owner comes first
  });

  it('follows the fix through its release, and notices when the error returns', async () => {
    const run = (await get(`/incidents/${id}`)).body.attempts[0];
    await post(`/runs/${run.id}/approve`).expect(200);
    await until(id, 'releasing');
    const release = await prisma.run.create({
      data: { projectId, kind: 'release', prompt: 'Release', branch: 'n/a', state: 'awaiting_promotion', data: { sha: MERGED } },
    });
    const promote = await until(id, 'promote');
    expect(promote.attempts[0].release).toMatchObject({ runId: release.id });
    await prisma.run.update({ where: { id: release.id }, data: { state: 'live' } });
    await prisma.release.create({ data: { projectId, env: 'prod', imageTag: 't2', sha: MERGED, status: 'live', runId: release.id } });
    await until(id, 'shipped');

    write('shop/prod/app', start + 10 * MIN, 'TypeError: no total for order 3');
    await scan(start + 11 * MIN);
    expect((await get(`/incidents/${id}`)).body).toMatchObject({ phase: 'returned', count: 3, liveSha: MERGED });
  });

  it('reopens a resolved error that returns, and leaves an ignored one alone', async () => {
    await post(`/incidents/${id}/status`, { status: 'ignored' }).expect(200);
    write('shop/prod/app', start + 20 * MIN, 'TypeError: no total for order 4');
    await scan(start + 21 * MIN);
    expect((await get(`/incidents/${id}`)).body).toMatchObject({ phase: 'ignored', count: 4 });
    await post(`/incidents/${id}/fix`).expect(409);

    await post(`/incidents/${id}/status`, { status: 'resolved' }).expect(200);
    write('shop/prod/app', start + 30 * MIN, 'TypeError: no total for order 5');
    await scan(start + 31 * MIN);
    expect((await get(`/incidents/${id}`)).body).toMatchObject({ phase: 'returned', count: 5 });
  });

  it('starts a fix again that an API restart cut off, once, and drops the old branch', async () => {
    const other = (await list()).find((i) => i.errorType === 'ContainerExited')!;
    const cut = (branch: string) =>
      prisma.run.create({ data: { projectId, incidentId: other.id, origin: 'incident', prompt: 'x', branch, state: 'implementing' } });
    const service = app.get(IncidentsService);
    const boot = () => app.get(RunsService).onApplicationBootstrap();
    await prisma.run.updateMany({ where: { incidentId: { not: other.id } }, data: { state: 'failed' } });

    outcome = 'pr_opened';
    await cut('poof/old');
    await boot();
    await service.restartInterrupted();
    const again = await until(other.id, 'review');
    expect(again.attempts).toHaveLength(2);
    fakeGitHub.deleteBranch.mockClear();
    await service.restartInterrupted();
    expect(fakeGitHub.deleteBranch).toHaveBeenCalledExactlyOnceWith('owner/shop', 'poof/old');
    expect((await get(`/incidents/${other.id}`)).body.attempts).toHaveLength(2);

    // Cut off twice in a row: something is wrong, so the owner decides.
    await prisma.run.updateMany({ where: { incidentId: other.id }, data: { state: 'implementing' } });
    await boot();
    await service.restartInterrupted();
    expect((await get(`/incidents/${other.id}`)).body).toMatchObject({ phase: 'fix_failed', attemptCount: 2 });
  });

  it('asks again after a restart in the middle of a merge', async () => {
    const run = await prisma.run.create({ data: { projectId, prompt: 'x', branch: 'b', state: 'merging', prNumber: 3 } });
    await app.get(RunsService).onApplicationBootstrap();
    expect(await prisma.run.findUniqueOrThrow({ where: { id: run.id }, include: { approvals: true } })).toMatchObject({
      state: 'awaiting_code_approval',
      approvals: [{ status: 'pending' }],
    });
  });

  it('requires the owner', async () => {
    await request(app.getHttpServer()).get('/incidents').expect(401);
    await request(app.getHttpServer()).post(`/incidents/${id}/fix`).expect(401);
    await post(`/incidents/${id}/status`, { status: 'nope' }).expect(400);
  });
});

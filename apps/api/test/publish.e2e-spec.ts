import { INestApplication } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { event, toSse, type WorkerInvocation } from '@poof/events';
import cookieParser from 'cookie-parser';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { App } from 'supertest/types.js';
import { SECRET_STORE } from '../src/agents/secret-store.js';
import { SESSION_COOKIE, SessionService } from '../src/auth/session.service.js';
import { GitHubService } from '../src/github/github.service.js';
import { applyHttpSecurity } from '../src/http-security.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import type { PullFile } from '../src/github/github.service.js';
import { PROJECT_LOGS } from '../src/incidents/log-source.js';
import { PROJECTS_CLOUD, type ProjectsCloud } from '../src/publish/cloud.js';
import { PublishService } from '../src/publish/publish.service.js';
import { WORKER_CLIENT } from '../src/runs/worker.client.js';

process.env.DATABASE_URL = 'postgresql://poof:poof@localhost:5433/poof_test';
process.env.POOF_OWNER_GITHUB_LOGIN = 'owner';
process.env.POOF_OWNER_GITHUB_ID = '1';
process.env.POOF_PUBLISH_ENABLED = 'true';
process.env.POOF_COMMIT = 'c'.repeat(40);
process.env.POOF_PUBLISH_TICK_MS = '40';
process.env.POOF_PUBLISH_WATCH_MS = '3600000';
process.env.POOF_HOME = mkdtempSync(join(tmpdir(), 'poof-e2e-'));
writeFileSync(
  join(process.env.POOF_HOME, 'github-app.json'),
  JSON.stringify({
    id: 1,
    slug: 'poof-owner',
    client_id: 'x',
    client_secret: 'x',
    pem: 'x',
    html_url: 'https://github.com/apps/poof-owner',
  }),
);

const SHA1 = '1'.repeat(40);
const SHA2 = '2'.repeat(40);
// As the proposal agent writes it for a repo with no poof.yaml: only a deploy: section.
const POOF_YAML = `deploy:
  services:
    - name: web
      port: 3000
      health: /api/health
      secrets: [API_KEY]
`;

const invocations: WorkerInvocation[] = [];
const fakeWorker = {
  async *invoke(inv: WorkerInvocation) {
    invocations.push(inv);
    yield toSse(event({ type: 'status', step: 'implementing' }));
    yield toSse(
      event({
        type: 'phase_result',
        outcome: 'pr_opened',
        summary:
          'Make deployable\n\n## Error logging\n- [added] high: api/pay.ts: failed payment call\n- [missing] critical: db.ts: lost connection',
        pr: { number: 11, url: 'https://github.com/owner/shop/pull/11' },
        commitSha: 'abc',
      }),
    );
  },
};

let moverYaml = POOF_YAML;
let installed = false;
let head = SHA1;

/** What GitHub says about the fix PR of owner/patch (D44). */
const HEAD = 'a'.repeat(40);
const TEST_MERGE = 'b'.repeat(40);
const SQUASHED = 'd'.repeat(40);
const cleanPr = () => ({
  state: 'open',
  merged: false,
  merge_commit_sha: TEST_MERGE as string | null,
  mergeable: true as boolean | null,
  head: { sha: HEAD, ref: 'x' },
  files: [{ filename: 'src/total.js', status: 'modified', deletions: 1 }, { filename: 'test/total.test.js', status: 'modified', deletions: 0 }] as PullFile[],
  main: SHA1,
  mergedTree: 'tree-1',
});
let patch = cleanPr();
let buildBroken = false;
const fakeGitHub = {
  isInstalled: vi.fn(async () => installed),
  listInstallations: vi.fn(async () => []),
  grantUrl: vi.fn(async () => 'https://github.com/apps/poof-owner/installations/new'),
  installUrl: vi.fn(
    async () => 'https://github.com/apps/poof-owner/installations/new',
  ),
  repoScopedToken: vi.fn(async () => 'ghs_scoped'),
  botAuthor: vi.fn(async () => ({
    name: 'poof-owner[bot]',
    email: 'bot@example.invalid',
  })),
  getPull: vi.fn(async (repo: string) => (repo === 'owner/patch' ? patch : {
    state: 'open',
    merged: false,
    merge_commit_sha: null,
    mergeable: true,
    head: { sha: 'abc', ref: 'x' },
  })),
  commit: vi.fn(async (_repo: string, sha: string) =>
    sha === TEST_MERGE ? { tree: 'tree-1', parents: [patch.main, patch.head.sha] } : { tree: patch.mergedTree, parents: [patch.main] },
  ),
  pullFiles: vi.fn(async () => patch.files),
  mergePull: vi.fn(async (repo: string, ..._rest: unknown[]) => {
    if (repo !== 'owner/patch') return SHA1;
    patch = { ...patch, state: 'closed', merged: true, merge_commit_sha: SQUASHED, main: SQUASHED };
    return SQUASHED;
  }),
  deleteBranch: vi.fn(async () => undefined),
  closePull: vi.fn(async () => undefined),
  readFileAt: vi.fn(async (repo: string) => (repo === 'owner/mover' ? moverYaml : POOF_YAML)),
  branchSha: vi.fn(async (repo: string) => (repo === 'owner/patch' ? patch.main : head)),
  zipball: vi.fn(async () => new Uint8Array([80, 75])),
};

const uploads = new Map<string, string>();
const jobs = new Map<string, { kind: string; polls: number; args: unknown }>();
const releases: Array<{ project: string; env: string; tag: string }> = [];
let site: Server;
let siteUrl = '';
let nextId = 0;
const fakeCloud: ProjectsCloud & { putSecret: ReturnType<typeof vi.fn> } = {
  putObject: async (key, body) =>
    void uploads.set(
      key,
      typeof body === 'string' ? body : `<${body.length} bytes>`,
    ),
  startApply: async (action, specKey, commit) => {
    const id = `apply-${++nextId}`;
    jobs.set(id, {
      kind: `apply:${action}`,
      polls: 0,
      args: { specKey, commit },
    });
    return id;
  },
  startBuild: async (o) => {
    const id = `build-${++nextId}`;
    jobs.set(id, { kind: 'build', polls: 0, args: o });
    return id;
  },
  job: async (id) => (buildBroken && jobs.get(id)!.kind === 'build' ? 'failed' : ++jobs.get(id)!.polls >= 2 ? 'succeeded' : 'running'),
  jobLog: async (id) =>
    jobs.get(id)!.kind === 'apply:diff'
      ? 'noise\nStack PoofProject-dev-shop\n[+] AWS::ECR::Repository Repo\nNumber of stacks with differences: 1\n'
      : 'ok',
  stackOutputs: async () => ({ QaSiteUrl: siteUrl, ProdSiteUrl: siteUrl }),
  release: async (project, env, tag) => {
    const id = `cmd-${++nextId}`;
    jobs.set(id, { kind: 'release', polls: 0, args: { project, env, tag } });
    return id;
  },
  command: async (id) =>
    ++jobs.get(id)!.polls >= 2
      ? { status: 'succeeded', stdout: 'released', stderr: '' }
      : { status: 'running', stdout: '', stderr: '' },
  createRevision: async ({ project, env, tag }) => {
    hostCalls.push(`revision ${project} ${env}`);
    return `rev-${tag}-${env}`;
  },
  revision: async () => ({ status: 'succeeded', detail: 'Active' }),
  endpoint: async (_project, env, name, id) => ({ status: endpoints.get(`${env}/${name}`) === id ? 'succeeded' : 'other', detail: '' }),
  pointEndpoint: async (_project, env, name, id) => void endpoints.set(`${env}/${name}`, id),
  probeNext: async () => ({ ok: !lambdaBroken, detail: lambdaBroken ? '502 from /api/health' : '200' }),
  lambdaLog: async () => 'Error: boom',
  recordRelease: async (project, env, tag) =>
    void releases.push({ project, env, tag }),
  putSecret: vi.fn(async () => undefined),
  backupProject: async (project) => {
    const id = `cmd-${++nextId}`;
    jobs.set(id, { kind: 'host:backup', polls: 0, args: { project } });
    hostCalls.push(`backup ${project}`);
    return id;
  },
  removeProject: async (project) => {
    const id = `cmd-${++nextId}`;
    jobs.set(id, { kind: 'host:remove', polls: 0, args: { project } });
    hostCalls.push(`remove ${project}`);
    return id;
  },
  deleteReleaseRecords: async (project) => void hostCalls.push(`delete-release-records ${project}`),
  remainingSecrets: async () => [],
};
const hostCalls: string[] = [];
const endpoints = new Map<string, string>();
let lambdaBroken = false;

const fakeSecrets = {
  create: vi.fn(),
  put: vi.fn(),
  remove: vi.fn(),
  isSet: vi.fn(async () => true),
};

async function waitFor<T>(
  fn: () => Promise<T>,
  ok: (v: T) => boolean,
  ms = 5000,
): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (ok(v) || Date.now() > end) return v;
    await new Promise((r) => setTimeout(r, 30));
  }
}

describe('Publish (e2e)', () => {
  let app: INestApplication<App>;
  let cookie: string;
  let prisma: PrismaService;

  beforeAll(async () => {
    site = createServer((req, res) => {
      res
        .writeHead(req.url === '/api/health' || req.url === '/' ? 200 : 404)
        .end('ok');
    }).listen(0, '127.0.0.1');
    await new Promise((r) => site.once('listening', r));
    siteUrl = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;

    const { AppModule } = await import('../src/app.module.js');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(GitHubService)
      .useValue(fakeGitHub)
      .overrideProvider(WORKER_CLIENT)
      .useValue(fakeWorker)
      .overrideProvider(SECRET_STORE)
      .useValue(fakeSecrets)
      .overrideProvider(PROJECTS_CLOUD)
      .useValue(fakeCloud)
      .overrideProvider(PROJECT_LOGS)
      .useValue({ read: async () => ({ events: [], truncated: false }) })
      .compile();
    app = moduleRef.createNestApplication<NestExpressApplication>();
    applyHttpSecurity(app as unknown as NestExpressApplication);
    app.use(cookieParser());
    await app.init();
    prisma = app.get(PrismaService);
    await prisma.project.deleteMany();
    await prisma.agentConnection.deleteMany();
    await prisma.agentConnection.create({
      data: {
        agent: 'claude-code',
        authKind: 'subscription_token',
        label: 'Mine',
        secretId: 'poof/dev/agents/x',
        isDefault: true,
        credentialSetAt: new Date(),
      },
    });
    await prisma.project.create({
      data: {
        slug: 'shop',
        name: 'shop',
        repoPath: 'owner/shop',
        defaultBranch: 'main',
        manifest: { name: 'shop' },
        environments: { create: [{ name: 'prod', port: 3970 }, { name: 'qa', port: 3971 }] },
      },
    });
    cookie = `${SESSION_COOKIE}=${await app.get(SessionService).create({ githubUserId: 1, githubLogin: 'owner' })}`;
  });

  afterAll(async () => {
    await prisma.project.deleteMany();
    await prisma.agentConnection.deleteMany();
    await app.close();
    site.close();
  });

  const http = () => request(app.getHttpServer());
  const overview = () =>
    http()
      .get('/projects/shop/publish')
      .set('Cookie', cookie)
      .then((r) => r.body);
  const latest = async () => (await overview()).runs[0];
  const stage = (
    run: { stages: Array<{ key: string; status: string }> },
    key: string,
  ) => run.stages.find((s) => s.key === key)?.status;

  it('publishes: repo access → proposal → diff → approval → apply → build → secrets → QA → promote → prod', async () => {
    const { body: run } = await http()
      .post('/projects/shop/publish')
      .set('Cookie', cookie)
      .expect(201);
    expect(run.kind).toBe('publish');

    // Waits until the app is installed on the repo.
    let r = await waitFor(latest, (x) => x.state === 'waiting');
    expect(r.stages[0]).toMatchObject({
      key: 'repo_access',
      status: 'waiting',
    });
    expect(r.stages[0].detail).toContain('installations/new');
    // The page offers "Install on this repo", and shows stages without AWS job ids.
    const ov = await overview();
    expect(ov.access).toEqual({ installed: false, grantUrl: 'https://github.com/apps/poof-owner/installations/new' });
    expect(ov.runs[0].stages[0]).not.toHaveProperty('external');
    await http()
      .post('/projects/shop/publish')
      .set('Cookie', cookie)
      .expect(409);
    installed = true;

    // The factory agent opens the proposal PR; the diff is computed; the run waits for approval.
    r = await waitFor(latest, (x) => x.state === 'awaiting_approval');
    expect(r.state).toBe('awaiting_approval');
    expect(r.spec).toBeTruthy(); // the approval panel shows the proposed spec
    expect(invocations[0]).toMatchObject({
      phase: 'implement',
      branch: `poof/publish-${run.id.slice(0, 8)}`,
      repo: { fullName: 'owner/shop' },
    });
    const inv = invocations[0];
    expect(inv.phase === 'implement' && inv.prompt).toContain('deploy:');
    expect(r.prUrl).toBe('https://github.com/owner/shop/pull/11');
    // An unlogged critical failure is shown with the approval, and doesn't stop the run.
    expect(r.logCheck).toMatchObject({ warn: true, items: [{ status: 'missing', severity: 'critical' }, { status: 'added' }] });
    expect(r.stages.find((s: { key: string }) => s.key === 'log_check')).toMatchObject({
      status: 'passed',
      detail: 'warning: 1 not logged, 1 added',
    });
    const preview = r.stages.find((s: { key: string }) => s.key === 'preview');
    expect(preview.output).toContain('AWS::ECR::Repository');
    // The spec uploaded for the apply job uses the project's slug and the validated deploy section.
    const specKey = `specs/shop/${run.id}.yaml`;
    expect(JSON.parse(uploads.get(specKey)!)).toMatchObject({
      name: 'shop',
      deploy: { services: [{ name: 'web', port: 3000 }] },
    });
    expect([...jobs.values()][0]).toMatchObject({
      kind: 'apply:diff',
      args: { specKey, commit: 'c'.repeat(40) },
    });

    // Approve: merge, apply the stack, build the image, then wait for the secret.
    await http()
      .post(`/publish-runs/${run.id}/approve`)
      .set('Cookie', cookie)
      .expect(200);
    r = await waitFor(latest, (x) => stage(x, 'secrets') === 'waiting');
    expect(stage(r, 'secrets')).toBe('waiting');
    expect(fakeGitHub.mergePull).toHaveBeenCalledWith(
      'owner/shop',
      11,
      expect.any(String),
    );
    const build = [...jobs.values()].find((j) => j.kind === 'build')!;
    expect(build.args).toMatchObject({
      project: 'shop',
      dockerfile: 'Dockerfile',
      context: '.',
      tag: expect.stringMatching(/^1111111-[0-9a-f]{8}$/),
    });
    let o = await overview();
    expect(o.project).toMatchObject({
      qaUrl: siteUrl,
      prodUrl: siteUrl,
      publishState: 'publishing',
    });
    expect(o.secrets).toEqual([
      { name: 'API_KEY', set: false, setAt: null, qaAvailable: true, qaSetAt: null },
    ]);

    // Secrets are write-only and must be named by the spec.
    await http()
      .put('/projects/shop/secrets/OTHER')
      .set('Cookie', cookie)
      .send({ value: 'x' })
      .expect(404);
    await http()
      .put('/projects/shop/secrets/API_KEY')
      .set('Cookie', cookie)
      .send({ value: 'two\nlines' })
      .expect(400);
    const set = await http()
      .put('/projects/shop/secrets/API_KEY')
      .set('Cookie', cookie)
      .send({ value: 'sk-test-value' })
      .expect(200);
    expect(set.body).toEqual({ name: 'API_KEY', set: true });
    expect(fakeCloud.putSecret).toHaveBeenCalledWith(
      'shop',
      'API_KEY',
      'sk-test-value',
    );

    // A value for QA only goes to its own secret and leaves the shared one alone (D41).
    const setAt = (await overview()).secrets[0].setAt;
    await http()
      .put('/projects/shop/secrets/API_KEY')
      .set('Cookie', cookie)
      .send({ value: 'sk-test-value-qa', env: 'qa' })
      .expect(200);
    expect(fakeCloud.putSecret).toHaveBeenLastCalledWith('shop', 'qa/API_KEY', 'sk-test-value-qa');
    expect((await overview()).secrets[0]).toMatchObject({ setAt, qaSetAt: expect.any(String) });
    await http()
      .put('/projects/shop/secrets/API_KEY')
      .set('Cookie', cookie)
      .send({ value: 'x', env: 'prod' })
      .expect(400);

    // QA release and check, then the promotion gate.
    r = await waitFor(latest, (x) => x.state === 'awaiting_promotion');
    expect(r.state).toBe('awaiting_promotion');
    expect(releases).toEqual([
      {
        project: 'shop',
        env: 'qa',
        tag: build.args && (build.args as { tag: string }).tag,
      },
    ]);
    await http()
      .post(`/publish-runs/${run.id}/approve`)
      .set('Cookie', cookie)
      .expect(200);
    r = await waitFor(latest, (x) => x.state === 'live');
    expect(r.state).toBe('live');
    expect(stage(r, 'verify_prod')).toBe('passed');

    o = await overview();
    expect(o.project).toMatchObject({
      publishState: 'published',
      releasedSha: SHA1,
    });
    expect(
      o.releases
        .map((x: { env: string; status: string }) => `${x.env}:${x.status}`)
        .sort(),
    ).toEqual(['prod:live', 'qa:live']);
    // The gateway's project list now links both envs to AWS instead of localhost.
    const listed = (await http().get('/projects').set('Cookie', cookie).expect(200)).body.find(
      (p: { slug: string }) => p.slug === 'shop',
    );
    expect(listed.environments).toEqual([
      { name: 'prod', port: 3970, url: siteUrl, up: true, hosted: true },
      { name: 'qa', port: 3971, url: siteUrl, up: true, hosted: true },
    ]);
    // A deployed app can't be removed from Poof: unpublish it first.
    expect(listed.removable).toMatchObject({ deployed: true, possible: false });
    await http().delete(`/projects/${listed.id}`).set('Cookie', cookie).expect(409);
    // The secret value is never stored by Poof.
    const dump =
      JSON.stringify(
        await prisma.$queryRawUnsafe('SELECT * FROM project_secrets'),
      ) + JSON.stringify(await prisma.runEvent.findMany());
    expect(dump).not.toContain('sk-test-value');
  });

  it('starts a release run on a new commit and skips the diff when the spec is unchanged', async () => {
    head = SHA2;
    await app.get(PublishService).watchMerges();
    let r = await waitFor(
      latest,
      (x) => x.kind === 'release' && x.state === 'awaiting_promotion',
    );
    expect(r).toMatchObject({ kind: 'release', state: 'awaiting_promotion' });
    expect(['preview', 'approval', 'apply'].map((k) => stage(r, k))).toEqual([
      'skipped',
      'skipped',
      'skipped',
    ]);
    expect(stage(r, 'secrets')).toBe('passed');

    // Watching again doesn't start a second run while one is active.
    await app.get(PublishService).watchMerges();
    expect(
      (await overview()).runs.filter(
        (x: { kind: string }) => x.kind === 'release',
      ),
    ).toHaveLength(1);

    // Rejecting the promotion leaves prod on the previous release.
    await http()
      .post(`/publish-runs/${r.id}/reject`)
      .set('Cookie', cookie)
      .expect(200);
    r = await waitFor(latest, (x) => x.state === 'rejected');
    expect(r.state).toBe('rejected');
    await http()
      .post(`/publish-runs/${r.id}/retry`)
      .set('Cookie', cookie)
      .expect(409);
    expect((await overview()).project.releasedSha).toBe(SHA1);
    // The same commit isn't retried automatically.
    await app.get(PublishService).watchMerges();
    expect(
      (await overview()).runs.filter(
        (x: { kind: string }) => x.kind === 'release',
      ),
    ).toHaveLength(1);
  });

  it('rolls prod back to an earlier release', async () => {
    const o = await overview();
    const qa = o.releases.find(
      (x: { env: string; status: string }) =>
        x.env === 'qa' && x.status === 'superseded',
    );
    const { body: run } = await http()
      .post('/projects/shop/rollback')
      .set('Cookie', cookie)
      .send({ env: 'qa', releaseId: qa.id })
      .expect(201);
    expect(run.kind).toBe('rollback');
    const r = await waitFor(
      latest,
      (x) => x.id === run.id && x.state === 'live',
    );
    expect(r.stages.map((s: { key: string }) => s.key)).toEqual([
      'release_qa',
      'test_qa',
    ]);
    expect(releases.at(-1)).toEqual({
      project: 'shop',
      env: 'qa',
      tag: qa.imageTag,
    });
  });

  it('resumes an interrupted stage from the database', async () => {
    // A stage left "running" with a recorded job id (as after an API restart) is picked up by the tick.
    const run = await prisma.run.findFirstOrThrow({
      where: { kind: 'rollback' },
    });
    const id = `build-${++nextId}`;
    jobs.set(id, { kind: 'release', polls: 0, args: {} });
    const resumed = await prisma.run.create({
      data: {
        projectId: run.projectId,
        kind: 'rollback',
        prompt: 'resume test',
        origin: 'publish',
        branch: 'n/a',
        state: 'running',
        data: { tag: 'abc1234-00000000', sha: SHA1 },
        stages: {
          create: [
            {
              key: 'release_qa',
              position: 0,
              status: 'running',
              external: { commandId: id },
            },
            { key: 'test_qa', position: 1 },
          ],
        },
      },
    });
    const done = await waitFor(
      () => prisma.run.findUniqueOrThrow({ where: { id: resumed.id } }),
      (x) => x.state === 'live',
    );
    expect(done.state).toBe('live');
    expect(releases.at(-1)).toEqual({
      project: 'shop',
      env: 'qa',
      tag: 'abc1234-00000000',
    });
  });

  it('applies the stack once more for an app from before QA secrets, with approval', async () => {
    const where = { project: { slug: 'shop' } };
    await prisma.projectSecret.updateMany({ where, data: { qaAvailable: false, qaSetAt: null } });
    await http()
      .put('/projects/shop/secrets/API_KEY')
      .set('Cookie', cookie)
      .send({ value: 'x', env: 'qa' })
      .expect(409);

    head = '4'.repeat(40);
    await app.get(PublishService).watchMerges();
    let r = await waitFor(latest, (x) => x.state === 'awaiting_approval');
    expect(r.stages.find((s: { key: string }) => s.key === 'spec_check').detail).toMatch(/QA secrets/);
    await http().post(`/publish-runs/${r.id}/approve`).set('Cookie', cookie).expect(200);
    r = await waitFor(latest, (x) => x.state === 'awaiting_promotion');
    expect(stage(r, 'apply')).toBe('passed');
    expect((await overview()).secrets[0]).toMatchObject({ set: true, qaAvailable: true });
    await http().post(`/publish-runs/${r.id}/reject`).set('Cookie', cookie).expect(200);
  });

  it('unpublishes: deletes the stack, backs up, takes the app down, and resets the project', async () => {
    await http()
      .post('/projects/shop/unpublish')
      .set('Cookie', cookie)
      .send({ confirm: 'wrong' })
      .expect(400);
    const { body: run } = await http()
      .post('/projects/shop/unpublish')
      .set('Cookie', cookie)
      .send({ confirm: 'shop' })
      .expect(201);
    expect(run.kind).toBe('unpublish');
    const r = await waitFor(latest, (x) => x.id === run.id && x.state === 'live');
    expect(r.stages.map((s: { key: string; status: string }) => `${s.key}:${s.status}`)).toEqual([
      'destroy:passed',
      'final_backup:passed',
      'take_down:passed',
      'cleanup:passed',
    ]);
    // Destroy runs first (CloudFront goes, so traffic stops), with the project's recorded spec.
    const destroy = [...jobs.values()].find((j) => j.kind === 'apply:destroy')!;
    expect(JSON.parse(uploads.get((destroy.args as { specKey: string }).specKey)!)).toMatchObject({
      name: 'shop',
      deploy: { services: [{ name: 'web' }] },
    });
    expect(hostCalls.slice(-3)).toEqual(['backup shop', 'remove shop', 'delete-release-records shop']);

    const o = await overview();
    expect(o.project).toMatchObject({ publishState: 'unpublished', qaUrl: null, prodUrl: null, releasedSha: null });
    expect(o.secrets).toEqual([]);
    expect(o.releases.some((x: { status: string }) => x.status === 'live')).toBe(false);
    const listed = (await http().get('/projects').set('Cookie', cookie).expect(200)).body.find(
      (p: { slug: string }) => p.slug === 'shop',
    );
    expect(listed.environments.every((e: { hosted: boolean }) => !e.hosted)).toBe(true);

    // Nothing left to remove, and no release on merge for an unpublished project.
    await http().post('/projects/shop/unpublish').set('Cookie', cookie).send({ confirm: 'shop' }).expect(409);
  });

  it('unpublishes a partly deployed app: cancels the run waiting on the owner and uses its applied spec', async () => {
    // Like prompt-craft-arena: Apply ran and the image built, but the run waits at Secrets and
    // the project has no recorded spec yet.
    const project = await prisma.project.create({
      data: { slug: 'arena', name: 'arena', repoPath: 'owner/arena', defaultBranch: 'main', publishState: 'publishing' },
    });
    const spec = { services: [{ name: 'web', port: 3000, health: '/', memory: 512, env: {}, secrets: ['OPENAI_API_KEY'], dockerfile: 'Dockerfile', context: '.', public: true }] };
    const waiting = await prisma.run.create({
      data: {
        projectId: project.id,
        kind: 'publish',
        prompt: 'Publish arena',
        origin: 'publish',
        branch: 'poof/publish-arena',
        state: 'waiting',
        data: { spec, sha: SHA1, tag: 'abc1234-00000000' },
        stages: {
          create: [
            { key: 'apply', position: 0, status: 'passed', startedAt: new Date(), endedAt: new Date() },
            { key: 'build', position: 1, status: 'passed', startedAt: new Date(), endedAt: new Date() },
            { key: 'secrets', position: 2, status: 'waiting', startedAt: new Date() },
            { key: 'release_qa', position: 3 },
          ],
        },
      },
    });
    const ov = async () => (await http().get('/projects/arena/publish').set('Cookie', cookie).expect(200)).body;
    expect((await ov()).unpublish).toEqual({ deployed: true, possible: true, reason: null });

    const { body: run } = await http()
      .post('/projects/arena/unpublish')
      .set('Cookie', cookie)
      .send({ confirm: 'arena' })
      .expect(201);
    const done = await waitFor(ov, (o) => o.runs[0]?.id === run.id && o.runs[0].state === 'live');
    expect(done.runs[0].stages.map((x: { status: string }) => x.status)).toEqual(['passed', 'passed', 'passed', 'passed']);
    const destroy = [...jobs.values()].filter((j) => j.kind === 'apply:destroy').at(-1)!;
    expect(JSON.parse(uploads.get((destroy.args as { specKey: string }).specKey)!)).toMatchObject({ name: 'arena', deploy: spec });

    // The waiting run is cancelled for good.
    const cancelled = done.runs.find((r: { id: string }) => r.id === waiting.id);
    expect(cancelled.state).toBe('failed');
    expect(cancelled.stages.find((x: { key: string }) => x.key === 'secrets').detail).toMatch(/cancelled/);
    await http().post(`/publish-runs/${waiting.id}/retry`).set('Cookie', cookie).expect(409);
    expect(done.project.publishState).toBe('unpublished');

    // Once unpublished, it can be removed from Poof (with its runs and history).
    const card = (await http().get('/projects').set('Cookie', cookie).expect(200)).body.find((p: { slug: string }) => p.slug === 'arena');
    expect(card.removable).toEqual({ deployed: false, possible: true, reason: null });
    await http().delete(`/projects/${project.id}`).set('Cookie', cookie).expect(204);
    expect(await prisma.run.count({ where: { projectId: project.id } })).toBe(0);
  });

  it('moves an app from ec2 to Lambda, one address at a time (D43)', async () => {
    const project = await prisma.project.create({
      data: { slug: 'mover', name: 'mover', repoPath: 'owner/mover', defaultBranch: 'main', manifest: { name: 'mover' }, publishState: 'published', releasedSha: SHA1, qaUrl: siteUrl, prodUrl: siteUrl },
    });
    const { deploySchema } = await import('@poof/manifest');
    const oldSpec = deploySchema.parse({ services: [{ name: 'web', port: 3000, health: '/api/health' }] });
    await prisma.project.update({ where: { id: project.id }, data: { deploySpec: oldSpec } });
    for (const env of ['qa', 'prod'])
      await prisma.release.create({ data: { projectId: project.id, env, imageTag: 'old', sha: SHA1, status: 'live' } });
    const ov = async () => (await http().get('/projects/mover/publish').set('Cookie', cookie).expect(200)).body;
    const run = async () => (await ov()).runs[0];
    const applies = () =>
      [...jobs.values()]
        .filter((j) => j.kind === 'apply:deploy' && (j.args as { specKey: string }).specKey.startsWith('specs/mover/'))
        .map((j) => JSON.parse(uploads.get((j.args as { specKey: string }).specKey)!).serving);

    moverYaml = 'deploy: { runtime: lambda, services: [{ name: web, port: 3000, health: /api/health }] }';
    head = '5'.repeat(40);
    await app.get(PublishService).watchMerges();
    let r = await waitFor(run, (x) => x?.state === 'awaiting_approval');
    expect(r.stages.find((s: { key: string }) => s.key === 'preview').detail).toMatch(/moves to lambda/);
    await http().post(`/publish-runs/${r.id}/approve`).set('Cookie', cookie).expect(200);
    r = await waitFor(run, (x) => x.state === 'awaiting_promotion');
    expect(r.state).toBe('awaiting_promotion');
    // Applying adds the functions and leaves both addresses; QA's moves once QA runs on Lambda.
    expect(applies()).toEqual([{ qa: 'ec2', prod: 'ec2' }, { qa: 'lambda', prod: 'ec2' }]);
    expect([...jobs.values()].filter((j) => j.kind === 'build').at(-1)!.args).toMatchObject({ runtime: 'lambda' });

    await http().post(`/publish-runs/${r.id}/approve`).set('Cookie', cookie).expect(200);
    r = await waitFor(run, (x) => x.state === 'live');
    expect(r.state).toBe('live');
    expect(applies().at(-1)).toEqual({ qa: 'lambda', prod: 'lambda' });
    expect((await ov()).releases.filter((x: { status: string }) => x.status === 'live').map((x: { runtime: string }) => x.runtime)).toEqual(['lambda', 'lambda']);

    // An image from before can't go back on Lambda.
    const image = (await ov()).releases.find((x: { env: string; runtime: string }) => x.env === 'prod' && x.runtime === 'ec2');
    const refused = await http().post('/projects/mover/rollback').set('Cookie', cookie).send({ env: 'prod', releaseId: image.id }).expect(409);
    expect(refused.body.message).toMatch(/built for ec2/);

    // A broken version never gets traffic, and its log is on the page. No more applies either.
    const before = endpoints.get('qa/live');
    lambdaBroken = true;
    head = '6'.repeat(40);
    await app.get(PublishService).watchMerges();
    r = await waitFor(run, (x) => x.state === 'failed');
    lambdaBroken = false;
    const failed = r.stages.find((s: { key: string }) => s.key === 'release_qa');
    expect(failed).toMatchObject({ status: 'failed', output: 'Error: boom', detail: expect.stringMatching(/502.*running version is unchanged/) });
    expect(endpoints.get('qa/live')).toBe(before);
    expect(applies()).toHaveLength(3);
    await prisma.project.delete({ where: { id: project.id } });
  });

  describe('fixes: QA first, then one review (D44)', () => {
    let projectId: string;
    let fixId: string;
    let incidentId: string;
    const spec = { services: [{ name: 'web', port: 3000, health: '/api/health', secrets: ['API_KEY'], env: {}, memory: 512, dockerfile: 'Dockerfile', context: '.', public: true }] };
    const auth = (method: 'get' | 'post', path: string) => http()[method](path).set('Cookie', cookie);
    const incident = async () => (await auth('get', `/incidents/${incidentId}`).expect(200)).body;
    const ov = async () => (await auth('get', '/projects/patch/publish').expect(200)).body;
    const watch = () => app.get(PublishService).watchMerges();
    const phase = async (p: string) => {
      const i = await waitFor(incident, (x) => x.phase === p);
      expect(i.phase).toBe(p);
      return i;
    };
    const released = () => releases.filter((r) => r.project === 'patch').map((r) => [r.env, r.tag]);
    const held = async () => (await incident()).attempts[0].hold;

    beforeEach(async () => {
      patch = cleanPr();
      buildBroken = false;
      releases.length = 0;
      fakeGitHub.mergePull.mockClear();
      fakeGitHub.closePull.mockClear();
      projectId = (
        await prisma.project.create({
          data: {
            slug: 'patch', name: 'patch', repoPath: 'owner/patch', publishState: 'published', releasedSha: SHA1, qaUrl: siteUrl, prodUrl: siteUrl, deploySpec: spec,
            secrets: { create: { name: 'API_KEY', setAt: new Date(), qaAvailable: true, qaSetAt: new Date() } },
            releases: { create: ['qa', 'prod'].map((env) => ({ env, imageTag: 'before', sha: SHA1, status: 'live' })) },
          },
        })
      ).id;
      const at = new Date();
      incidentId = (
        await prisma.incident.create({
          data: { projectId, env: 'prod', source: 'log', errorType: 'TypeError', fingerprint: 'f', message: 'no total', excerpt: 'x', count: 1, firstSeen: at, lastSeen: at },
        })
      ).id;
      fixId = (
        await prisma.run.create({
          data: {
            projectId, incidentId, origin: 'incident', prompt: 'Fix it', summary: '# Guard the empty cart', branch: 'poof/fix', state: 'awaiting_code_approval', prNumber: 9, prUrl: 'https://github.com/owner/patch/pull/9', commitSha: HEAD,
            approvals: { create: { gate: 'code' } },
            events: { create: { seq: 1, type: 'proof', ts: at, payload: { type: 'proof', ok: true, ts: at } } },
          },
        })
      ).id;
    });
    afterEach(async () => {
      await waitFor(() => prisma.run.count({ where: { projectId, state: 'running' } }), (n) => n === 0);
      await prisma.project.delete({ where: { id: projectId } });
    });

    it('releases the PR to QA unmerged, and one approval merges it and ships the same build', async () => {
      await watch();
      const i = await phase('review');
      expect(i.attempts[0]).toMatchObject({ state: 'in_qa', hold: null, pipeline: { state: 'awaiting_review', current: 'review' } });
      expect(fakeGitHub.zipball).toHaveBeenLastCalledWith('owner/patch', TEST_MERGE);
      expect(fakeGitHub.mergePull).not.toHaveBeenCalled();
      expect(released().map(([env]) => env)).toEqual(['qa']);
      // The PR has one owner: the ordinary code gate is closed meanwhile.
      await auth('post', `/runs/${fixId}/approve`).expect(409);
      await auth('post', `/runs/${fixId}/reject`).expect(409);

      await auth('post', `/publish-runs/${i.attempts[0].pipeline.runId}/approve`).expect(200);
      await waitFor(ov, (o) => o.runs[0].state === 'live');
      const done = await phase('shipped');
      expect(fakeGitHub.mergePull).toHaveBeenCalledWith('owner/patch', 9, 'Guard the empty cart', HEAD);
      const [[, qaTag], prod] = released();
      expect(prod).toEqual(['prod', qaTag]);
      expect(done.attempts[0]).toMatchObject({ state: 'merged', pipeline: { state: 'live', current: null } });
      const o = await ov();
      expect(o.project.releasedSha).toBe(SQUASHED);
      expect(o.releases.filter((r: { status: string }) => r.status === 'live').map((r: { sha: string }) => r.sha)).toEqual([SQUASHED, SQUASHED]);
      expect((await prisma.approval.findFirstOrThrow({ where: { runId: fixId } })).status).toBe('approved');
      // The merge is on prod already: no release run for it.
      await watch();
      expect((await ov()).runs).toHaveLength(1);
    });

    it('puts the previous version back on QA when the fix is rejected', async () => {
      await watch();
      const { runId } = (await phase('review')).attempts[0].pipeline;
      await auth('post', `/publish-runs/${runId}/reject`).expect(200);
      await waitFor(async () => released().length, (n) => n === 2);
      expect(released()[1]).toEqual(['qa', 'before']);
      expect(fakeGitHub.closePull).toHaveBeenCalledWith('owner/patch', 9);
      expect(fakeGitHub.mergePull).not.toHaveBeenCalled();
      await phase('fix_failed');
      expect((await incident()).attempts[0].state).toBe('rejected');
      await auth('post', `/publish-runs/${runId}/retry`).expect(409);
      await waitFor(ov, (o) => o.runs[0].state === 'live');
    });

    it('takes the approval back when the default branch moved after QA', async () => {
      await watch();
      const { runId } = (await phase('review')).attempts[0].pipeline;
      patch.main = SHA2;
      await auth('post', `/publish-runs/${runId}/approve`).expect(200);
      const i = await waitFor(incident, (x) => x.attempts[0].state !== 'in_qa');
      expect(fakeGitHub.mergePull).not.toHaveBeenCalled();
      expect(i.attempts[0]).toMatchObject({ state: 'awaiting_code_approval', hold: 'main changed after the fix was built' });
      await waitFor(async () => released().length, (n) => n === 2);
      expect(released().every(([env]) => env === 'qa')).toBe(true);
      await waitFor(ov, (o) => o.runs[0].kind === 'rollback' && o.runs[0].state === 'live');
      await watch();
      expect((await ov()).runs[0]).toMatchObject({ kind: 'release', sha: SHA2 });
      expect(await held()).toMatch(/main has changes that aren't on prod/);
    });

    it('keeps the build off prod when the merged code differs from what QA ran', async () => {
      patch.mergedTree = 'tree-2';
      await watch();
      const { runId } = (await phase('review')).attempts[0].pipeline;
      await auth('post', `/publish-runs/${runId}/approve`).expect(200);
      const o = await waitFor(ov, (x) => x.runs[0].state === 'failed');
      expect(o.runs[0].error).toMatch(/isn't the code QA ran/);
      expect(released().map(([env]) => env)).toEqual(['qa']);
      await watch();
      expect((await ov()).runs[0]).toMatchObject({ kind: 'release', sha: SQUASHED });
    });

    it('leaves the promotion to an ordinary release when the PR is merged on GitHub', async () => {
      await watch();
      const { runId } = (await phase('review')).attempts[0].pipeline;
      patch = { ...patch, state: 'closed', merged: true, merge_commit_sha: SQUASHED, main: SQUASHED };
      await prisma.runStage.updateMany({ where: { runId, key: 'review' }, data: { external: {} } }); // a minute later
      await waitFor(ov, (x) => x.runs[0].state !== 'awaiting_review');
      expect((await incident()).attempts[0].state).toBe('merged');
      await watch();
      await phase('promote');
      expect(released().every(([env]) => env === 'qa')).toBe(true);
    });

    it('stops when a step fails, and can be retried', async () => {
      buildBroken = true;
      await watch();
      const i = await phase('stopped');
      buildBroken = false;
      await auth('post', `/publish-runs/${i.attempts[0].pipeline.runId}/retry`).expect(200);
      await phase('review');
    });

    it.each<[string, () => unknown, RegExp]>([
      ['QA shares a key with prod', () => prisma.projectSecret.updateMany({ where: { projectId }, data: { qaSetAt: null } }), /no value of its own for API_KEY/],
      ['QA on Lambda can still read the shared keys', () => prisma.project.update({ where: { id: projectId }, data: { deploySpec: { ...spec, runtime: 'lambda' } } }), /still read the keys/],
      ['it changes a protected file', () => patch.files.push({ filename: '.github/workflows/ci.yml', status: 'modified', deletions: 0 }), /the CI setup/],
      ['the PR got other commits', () => (patch.head = { sha: SHA2, ref: 'x' }), /did not test/],
      ['nothing proves it', () => prisma.runEvent.deleteMany({ where: { runId: fixId } }), /no test proves it/],
      ['it conflicts', () => (patch.mergeable = false), /conflicts with main/],
      ['main is ahead of prod', () => (patch.main = SHA2), /aren't on prod yet/],
    ])('keeps two approvals when %s', async (_why, change, reason) => {
      await change();
      await watch();
      expect(await held()).toMatch(reason);
      expect(await incident()).toMatchObject({ phase: 'review', attempts: [{ state: 'awaiting_code_approval', pipeline: null }] });
      expect(released().filter(([, tag]) => tag.startsWith('b'))).toEqual([]);
    });

    it("applies a Lambda app's stack once more when QA has all its own keys", async () => {
      await prisma.project.update({ where: { id: projectId }, data: { deploySpec: { ...spec, runtime: 'lambda' } } });
      await prisma.release.updateMany({ where: { projectId }, data: { runtime: 'lambda' } });
      fakeGitHub.readFileAt.mockResolvedValueOnce(`deploy: ${JSON.stringify({ ...spec, runtime: 'lambda' })}`);
      patch.main = SHA2;
      await watch();
      let o = await waitFor(ov, (x) => x.runs[0]?.state === 'awaiting_approval');
      expect(o.runs[0].stages[0].detail).toMatch(/takes away QA's access/);
      await auth('post', `/publish-runs/${o.runs[0].id}/approve`).expect(200);
      o = await waitFor(ov, (x) => x.runs[0].state === 'awaiting_promotion');
      expect(JSON.parse(uploads.get(`specs/patch/${o.runs[0].id}.yaml`)!)).toMatchObject({ qaOwnSecrets: true });
      expect((await prisma.project.findUniqueOrThrow({ where: { id: projectId } })).qaSecretsIsolated).toBe(true);
    });
  });

  it('refuses to unpublish an app with nothing in AWS', async () => {
    await prisma.project.create({ data: { slug: 'fresh', name: 'fresh', repoPath: 'owner/fresh', defaultBranch: 'main' } });
    const o = (await http().get('/projects/fresh/publish').set('Cookie', cookie).expect(200)).body;
    expect(o.unpublish).toMatchObject({ deployed: false, possible: false });
    await http().post('/projects/fresh/unpublish').set('Cookie', cookie).send({ confirm: 'fresh' }).expect(409);

    // Never published: removable, unless a run is in progress or waiting (here a factory PR).
    const fresh = await prisma.project.findUniqueOrThrow({ where: { slug: 'fresh' } });
    const factory = await prisma.run.create({
      data: { projectId: fresh.id, prompt: 'x', branch: 'poof/x', state: 'awaiting_code_approval' },
    });
    const card = async () =>
      (await http().get('/projects').set('Cookie', cookie).expect(200)).body.find((p: { slug: string }) => p.slug === 'fresh');
    expect((await card()).removable).toMatchObject({ deployed: false, possible: false, reason: expect.stringMatching(/factory run/) });
    await http().delete(`/projects/${fresh.id}`).set('Cookie', cookie).expect(409);
    await prisma.run.update({ where: { id: factory.id }, data: { state: 'rejected' } });
    await http().delete(`/projects/${fresh.id}`).set('Cookie', cookie).expect(204);
  });
});

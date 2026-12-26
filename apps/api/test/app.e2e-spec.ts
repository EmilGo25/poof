import { INestApplication } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { App } from 'supertest/types.js';
import { SESSION_COOKIE, SessionService } from '../src/auth/session.service.js';
import { GitHubService, type InstallationRepo } from '../src/github/github.service.js';
import { applyHttpSecurity } from '../src/http-security.js';
import { PrismaService } from '../src/prisma/prisma.service.js';

process.env.DATABASE_URL = 'postgresql://poof:poof@localhost:5433/poof_test';
process.env.POOF_OWNER_GITHUB_LOGIN = 'owner';
process.env.POOF_OWNER_GITHUB_ID = '1';
process.env.POOF_HOME = mkdtempSync(join(tmpdir(), 'poof-e2e-'));

const repo = (name: string): InstallationRepo => ({
  installationId: 1,
  fullName: `owner/${name}`,
  name,
  private: true,
  defaultBranch: 'main',
  description: null,
  pushedAt: '2026-12-01T00:00:00Z',
  htmlUrl: `https://github.com/owner/${name}`,
});

const GRANT_URL = 'https://github.com/settings/installations/1';

const fakeGitHub = {
  listInstallations: vi.fn(async () => [{ id: 1, account: 'owner', accountType: 'User' }]),
  listInstallationRepos: vi.fn(async () => [repo('form-filler'), repo('with-manifest')]),
  // Public repos of the owner: one the app already reaches, one it doesn't.
  listOwnerPublicRepos: vi.fn(async () => [
    { ...repo('form-filler'), private: false },
    { ...repo('public-only'), private: false, pushedAt: '2026-12-20T00:00:00Z' },
  ]),
  grantUrl: vi.fn(async () => GRANT_URL),
  isInstalled: vi.fn(async (fullName: string) => fullName !== 'owner/public-only'),
  readFile: vi.fn(async (_id: number, fullName: string) =>
    fullName === 'owner/with-manifest'
      ? 'name: with-manifest\nicon: "🧪"\nenvs: { prod: { port: 3500 }, qa: { port: 3501 } }\n'
      : null,
  ),
};

describe('Poof API (e2e)', () => {
  let app: INestApplication<App>;
  let cookie: string;

  beforeAll(async () => {
    const { AppModule } = await import('../src/app.module.js');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(GitHubService)
      .useValue(fakeGitHub)
      .compile();
    app = moduleRef.createNestApplication<NestExpressApplication>();
    applyHttpSecurity(app as unknown as NestExpressApplication);
    app.use(cookieParser());
    await app.init();
    await app.get(PrismaService).project.deleteMany();
    const token = await app.get(SessionService).create({ githubUserId: 1, githubLogin: 'owner' });
    cookie = `${SESSION_COOKIE}=${token}`;
  });

  afterAll(async () => {
    await app.close();
  });

  it('rejects a valid session that belongs to another GitHub account', async () => {
    const token = await app.get(SessionService).create({ githubUserId: 2, githubLogin: 'owner' });
    await request(app.getHttpServer()).get('/projects').set('Cookie', `${SESSION_COOKIE}=${token}`).expect(401);
  });

  it('sends basic security headers', async () => {
    const res = await request(app.getHttpServer()).get('/health');
    expect(res.headers).toMatchObject({ 'x-content-type-options': 'nosniff', 'cache-control': 'no-store' });
    expect(res.headers).not.toHaveProperty('x-powered-by');
  });

  it('GET /health is public and reports setup status', async () => {
    const res = await request(app.getHttpServer()).get('/health').expect(200);
    expect(res.body).toMatchObject({ ok: true, db: true, githubApp: null });
  });

  it('rejects requests without an owner session', async () => {
    await request(app.getHttpServer()).get('/projects').expect(401);
    await request(app.getHttpServer()).get('/projects').set('Cookie', `${SESSION_COOKIE}=forged`).expect(401);
  });

  it('GET /auth/me returns the owner', async () => {
    const res = await request(app.getHttpServer()).get('/auth/me').set('Cookie', cookie).expect(200);
    expect(res.body.login).toBe('owner');
  });

  it('registers a repo without poof.yaml on the first free port pair', async () => {
    const res = await request(app.getHttpServer())
      .post('/projects')
      .set('Cookie', cookie)
      .send({ repoFullName: 'owner/form-filler' })
      .expect(201);
    expect(res.body.slug).toBe('form-filler');
    expect(res.body.bootstrapState).toBe('pending');
    const ports = res.body.environments.map((e: { name: string; port: number }) => [e.name, e.port]).sort();
    expect(ports).toEqual([
      ['prod', 3010],
      ['qa', 3011],
    ]);
  });

  it('uses ports and icon from an existing poof.yaml', async () => {
    const res = await request(app.getHttpServer())
      .post('/projects')
      .set('Cookie', cookie)
      .send({ repoFullName: 'owner/with-manifest' })
      .expect(201);
    expect(res.body.icon).toBe('🧪');
    expect(res.body.bootstrapState).toBe('merged');
    expect(res.body.environments.map((e: { port: number }) => e.port).sort()).toEqual([3500, 3501]);
  });

  it('refuses duplicates, unknown repos and bad input', async () => {
    const post = (body: object) => request(app.getHttpServer()).post('/projects').set('Cookie', cookie).send(body);
    await post({ repoFullName: 'owner/form-filler' }).expect(409);
    await post({ repoFullName: 'owner/nope' }).expect(404);
    await post({ repoFullName: 'not a repo' }).expect(400);
  });

  it('lists projects with environment status and marks registered repos', async () => {
    const list = await request(app.getHttpServer()).get('/projects').set('Cookie', cookie).expect(200);
    expect(list.body.map((p: { slug: string }) => p.slug)).toEqual(['form-filler', 'with-manifest']);
    expect(list.body[0].environments[0]).toMatchObject({ name: 'prod', url: 'http://localhost:3010' });
    expect(typeof list.body[0].environments[0].up).toBe('boolean');

    const res = await request(app.getHttpServer()).get('/projects/available-repos').set('Cookie', cookie).expect(200);
    const repos = res.body.repos as Array<{ fullName: string; registered: boolean; access: string; grantUrl?: string }>;
    // Installed repos once each, plus the public repo the app can't reach yet, newest first.
    expect(repos.map((r) => r.fullName)).toEqual(['owner/public-only', 'owner/form-filler', 'owner/with-manifest']);
    expect(repos[0]).toMatchObject({ access: 'needed', grantUrl: GRANT_URL, registered: false });
    expect(repos.slice(1).every((r) => r.access === 'granted' && r.registered && !r.grantUrl)).toBe(true);
    expect(res.body.grantUrl).toBe(GRANT_URL);
    expect(fakeGitHub.listOwnerPublicRepos).toHaveBeenCalledWith('owner', expect.any(Array));
  });

  it('reports whether the app can reach a repo yet, and refuses to register one it cannot', async () => {
    const check = (repo: string) => request(app.getHttpServer()).get('/projects/repo-access').query({ repo }).set('Cookie', cookie);
    expect((await check('owner/public-only').expect(200)).body).toEqual({ granted: false });
    expect((await check('owner/form-filler').expect(200)).body).toEqual({ granted: true });
    await check('not a repo').expect(400);
    await request(app.getHttpServer())
      .post('/projects')
      .set('Cookie', cookie)
      .send({ repoFullName: 'owner/public-only' })
      .expect(404);
  });

  it('deletes a project', async () => {
    const list = await request(app.getHttpServer()).get('/projects').set('Cookie', cookie);
    await request(app.getHttpServer()).delete(`/projects/${list.body[1].id}`).set('Cookie', cookie).expect(204);
    await request(app.getHttpServer()).delete(`/projects/${list.body[1].id}`).set('Cookie', cookie).expect(404);
  });
});

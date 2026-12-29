import { describe, expect, it } from 'vitest';
import { deploySchema, parseManifest, runtimeOf, secretNames } from './index.js';

const formFiller = `
name: form-filler
deploy:
  services:
    - name: web
      port: 3000
      health: /api/health
      secrets: [ANTHROPIC_API_KEY]
`;

const errorsOf = (spec: unknown) => {
  const r = deploySchema.safeParse(spec);
  return r.success ? [] : r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
};

const web = { name: 'web', port: 3000 };

describe('deploy spec', () => {
  it('accepts the form-filler pilot and fills in defaults', () => {
    const r = parseManifest(formFiller);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const svc = r.manifest.deploy!.services[0];
    expect(svc).toMatchObject({ dockerfile: 'Dockerfile', context: '.', public: true, memory: 512, env: {} });
    expect(r.manifest.deploy!.postgres).toBeUndefined();
    expect(secretNames(r.manifest.deploy!)).toEqual(['ANTHROPIC_API_KEY']);
  });

  it('accepts Postgres with a migrate command', () => {
    expect(errorsOf({ services: [{ ...web, migrate: 'npx prisma migrate deploy' }], postgres: {} })).toEqual([]);
    expect(deploySchema.parse({ services: [web], postgres: {} }).postgres).toEqual({ version: 17 });
  });

  it('rejects unknown keys anywhere, including v2 blocks', () => {
    expect(errorsOf({ services: [web], integrations: { github_app: {} } }).join()).toMatch(/integrations/);
    expect(errorsOf({ services: [{ ...web, privileged: true }] }).join()).toMatch(/privileged/);
    expect(errorsOf({ services: [web], postgres: { version: 17, public: true } }).join()).toMatch(/public/);
  });

  it('allows exactly one public service in v1', () => {
    expect(errorsOf({ services: [] }).join()).toMatch(/exactly one service/);
    expect(errorsOf({ services: [web, { ...web, name: 'api' }] }).join()).toMatch(/exactly one service/);
    expect(errorsOf({ services: [{ ...web, public: false }] }).join()).toMatch(/only a public service/);
  });

  it('keeps build paths inside the repo', () => {
    for (const dockerfile of ['/etc/passwd', '../other/Dockerfile', 'a/../../b', 'a\\b']) {
      expect(errorsOf({ services: [{ ...web, dockerfile }] }).join()).toMatch(/inside the repo/);
    }
    expect(errorsOf({ services: [{ ...web, dockerfile: 'docker/web.Dockerfile', context: 'apps/web' }] })).toEqual([]);
  });

  it('enforces resource limits', () => {
    expect(errorsOf({ services: [{ ...web, memory: 4096 }] })).not.toEqual([]);
    expect(errorsOf({ services: [{ ...web, memory: 64 }] })).not.toEqual([]);
    expect(errorsOf({ services: [web], budget_usd: 5 }).join()).toMatch(/budget_usd/);
    expect(errorsOf({ services: [{ ...web, port: 0 }] })).not.toEqual([]);
    expect(errorsOf({ services: [web], postgres: { version: 12 } })).not.toEqual([]);
  });

  it('validates env and secret names and stops collisions', () => {
    expect(errorsOf({ services: [{ ...web, env: { 'bad-name': 'x' } }] })).not.toEqual([]);
    expect(errorsOf({ services: [{ ...web, secrets: ['lower'] }] })).not.toEqual([]);
    expect(errorsOf({ services: [{ ...web, env: { PORT: '8080' } }] }).join()).toMatch(/set by Poof/);
    expect(errorsOf({ services: [{ ...web, secrets: ['DATABASE_URL'] }] }).join()).toMatch(/set by Poof/);
    expect(errorsOf({ services: [{ ...web, env: { API_KEY: 'x' }, secrets: ['API_KEY'] }] }).join()).toMatch(/also a secret/);
    expect(errorsOf({ services: [{ ...web, secrets: ['A_KEY', 'A_KEY'] }] }).join()).toMatch(/twice/);
  });

  it('requires a health path that starts with /', () => {
    expect(errorsOf({ services: [{ ...web, health: 'health' }] })).not.toEqual([]);
    expect(errorsOf({ services: [{ ...web, health: '/a b' }] })).not.toEqual([]);
  });

  it('keeps specs without a runtime on ec2, and unchanged (D42)', () => {
    const old = deploySchema.parse({ services: [web] });
    expect(old).not.toHaveProperty('runtime'); // or every published app would need a new approval
    expect(runtimeOf(old)).toBe('ec2');
    expect(runtimeOf(deploySchema.parse({ runtime: 'lambda', services: [web] }))).toBe('lambda');
    expect(errorsOf({ runtime: 'fargate', services: [web] })).not.toEqual([]);
  });

  it('refuses on lambda what only the host has', () => {
    expect(errorsOf({ runtime: 'lambda', services: [web], postgres: {} }).join()).toMatch(/Postgres needs runtime: ec2/);
    expect(errorsOf({ runtime: 'lambda', services: [{ ...web, migrate: 'x' }] }).join()).toMatch(/migrate command needs runtime: ec2/);
    expect(errorsOf({ services: [{ ...web, secrets: ['AWS_LAMBDA_X'] }] }).join()).toMatch(/reserved by Lambda/);
  });
});

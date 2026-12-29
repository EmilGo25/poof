import { describe, expect, it } from 'vitest';
import { allocatePorts, parseDeploySection, parseManifest } from './index.js';

const formFiller = `
name: form-filler
repo: { provider: github, path: EmilGo25/form-filler }
runtime:
  mode: process
  install: npm ci
  build: npm run build
  start: npx next start -p $PORT
  health: /
envs:
  prod: { port: 3010 }
  qa:   { port: 3011 }
factory:
  plan_gate: auto
  verify: npm run lint && npm run typecheck
`;

describe('parseManifest', () => {
  it('accepts the form-filler pilot manifest and applies defaults', () => {
    const r = parseManifest(formFiller);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.manifest.runtime?.mode).toBe('process');
    expect(r.manifest.envs?.qa.port).toBe(3011);
  });

  it('accepts a minimal manifest', () => {
    expect(parseManifest('name: x').ok).toBe(true);
  });

  it('rejects equal prod and qa ports', () => {
    const r = parseManifest('name: x\nenvs: { prod: { port: 3010 }, qa: { port: 3010 } }');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.join()).toMatch(/ports must differ/);
  });

  it('requires exactly one public app in hybrid mode', () => {
    const r = parseManifest(`
name: blindbench
runtime:
  mode: hybrid
  compose: { file: docker/docker-compose.dev.yml, services: [postgres] }
  apps:
    - { name: backend, start: npm start }
`);
    expect(r.ok).toBe(false);
  });

  it('reports invalid YAML without throwing', () => {
    const r = parseManifest('name: [');
    expect(r.ok).toBe(false);
  });
});

describe('allocatePorts', () => {
  it('starts at 3010/3011', () => {
    expect(allocatePorts([])).toEqual({ prod: 3010, qa: 3011 });
  });
  it('skips taken pairs', () => {
    expect(allocatePorts([3010, 3011, 3021])).toEqual({ prod: 3030, qa: 3031 });
  });
});

describe('parseDeploySection', () => {
  const deployOnly = `deploy:
  services:
    - name: web
      port: 3000
      health: /api/health
      secrets: [ANTHROPIC_API_KEY]
`;

  it('accepts a poof.yaml with only a deploy: section (as the proposal agent writes it)', () => {
    const r = parseDeploySection(deployOnly);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.deploy.services[0]).toMatchObject({ name: 'web', port: 3000, memory: 512 });
  });

  it('ignores the rest of the manifest', () => {
    expect(parseDeploySection(`name: Not A Valid Name\n${deployOnly}`).ok).toBe(true);
  });

  it('reports a missing section and invalid deploy keys with their path', () => {
    expect(parseDeploySection('name: x')).toEqual({ ok: false, errors: ['no deploy: section'] });
    const r = parseDeploySection('deploy:\n  services:\n    - { name: web, port: 3000, cpu: 2 }');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors[0]).toMatch(/^deploy\.services\.0/);
  });

  it('rejects invalid YAML and a non-mapping root', () => {
    expect(parseDeploySection('deploy: [').ok).toBe(false);
    expect(parseDeploySection('- a').ok).toBe(false);
  });
});

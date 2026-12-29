import type { DeploySpec } from '@poof/manifest';
import { lambdaRelease, type LambdaCloud, type LambdaReleaseState } from './lambda-release.js';

const spec = { runtime: 'lambda', services: [{ name: 'web', port: 3000, health: '/api/health' }] } as unknown as DeploySpec;
const o = { project: 'shop', env: 'prod' as const, tag: 't', spec };

function cloud(over: Partial<LambdaCloud> = {}) {
  const at: Record<string, string> = { live: 'old', next: 'old' };
  const calls: string[] = [];
  const c: LambdaCloud = {
    createRevision: async () => (calls.push('create'), 'new'),
    revision: async () => ({ status: 'succeeded', detail: 'Active' }),
    endpoint: async (_p, _e, name, id) => ({ status: at[name] === id ? 'succeeded' : 'other', detail: '' }),
    pointEndpoint: async (_p, _e, name, id) => {
      calls.push(`point ${name}`);
      at[name] = id;
    },
    probeNext: async () => (calls.push('probe'), { ok: true, detail: '200' }),
    lambdaLog: async () => '',
    ...over,
  };
  return { c, at, calls };
}

async function run(c: LambdaCloud, ticks = 20) {
  let state: LambdaReleaseState = {};
  for (let i = 0; i < ticks; i++) {
    const r = await lambdaRelease(c, o, state);
    if (r.status !== 'running') return r;
    state = JSON.parse(JSON.stringify(r.state)); // as it survives a restart
  }
  return { status: 'running' as const, state };
}

describe('release to Lambda', () => {
  it('checks the new version before it gets traffic', async () => {
    const { c, at, calls } = cloud();
    expect(await run(c)).toEqual({ status: 'succeeded' });
    expect(calls).toEqual(['create', 'point next', 'probe', 'point live']);
    expect(at.live).toBe('new');
  });

  it('leaves the running version alone when the new one does not answer', async () => {
    const { c, at } = cloud({ probeNext: async () => ({ ok: false, detail: '502 from /api/health' }) });
    expect(await run(c)).toMatchObject({ status: 'failed', detail: expect.stringMatching(/502 from \/api\/health; the running version is unchanged/) });
    expect(at.live).toBe('old');
  });

  it('leaves it alone when Lambda rejects the version', async () => {
    const { c, at } = cloud({ revision: async () => ({ status: 'failed', detail: 'package too large' }) });
    expect(await run(c)).toMatchObject({ status: 'failed', detail: expect.stringContaining('package too large') });
    expect(at).toEqual({ live: 'old', next: 'old' });
  });

  it('fails once when an endpoint cannot move, but not over an older failure', async () => {
    let points = 0;
    const { c } = cloud({
      endpoint: async () => ({ status: 'failed', detail: 'no capacity' }),
      pointEndpoint: async () => {
        points++;
      },
    });
    expect(await run(c)).toMatchObject({ status: 'failed', detail: expect.stringContaining('no capacity') });
    expect(points).toBe(1);
  });
});

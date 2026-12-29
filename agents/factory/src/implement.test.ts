import type { ImplementInvocation, RunEvent } from '@poof/events';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import type { AgentRunOptions } from './agents/types.js';
import { implement } from './implement.js';

/**
 * One test's agent turns and what the worker did with them, by run id. Nothing is shared between
 * tests, because Vitest doesn't stop the work of a test that timed out.
 */
interface Scenario {
  turns: Array<(cwd: string) => string>;
  prompts: string[];
  pulls: Array<{ body: string }>;
}
const scenarios = vi.hoisted(() => new Map<string, Scenario>());

vi.mock('./github.js', () => ({
  openPullRequest: async (o: { fullName: string; body: string }) => {
    scenarios.get(basename(o.fullName))!.pulls.push(o);
    return { number: 1, url: `https://github.com/${o.fullName}/pull/1` };
  },
}));
vi.mock('./secrets.js', () => ({ getCredential: async () => 'credential-value' }));
vi.mock('./agents/index.js', () => ({
  newOutcome: () => ({ ok: false, summary: '', costUsd: 0 }),
  getAgent: () => ({
    // oxlint-disable-next-line require-yield
    async *run(o: AgentRunOptions) {
      const scenario = scenarios.get(basename(o.cwd))!;
      scenario.prompts.push(o.prompt);
      o.outcome.summary = scenario.turns.shift()!(o.cwd);
      o.outcome.ok = true;
      o.outcome.costUsd += 0.5;
    },
  }),
}));

const SECTION = '\n\n## Regression test\n- command: `node --test a.test.js`\n- files: `a.test.js`';
const fix = (cwd: string) => writeFileSync(join(cwd, 'a.js'), 'module.exports = (x) => x?.y ?? 0;\n');
const test = (cwd: string, arg: string, want: number) =>
  writeFileSync(join(cwd, 'a.test.js'), `require('node:assert').equal(require('./a.js')(${arg}), ${want});\n`);

// The worker's GitHub addresses lead to local repositories. Set once for all tests in this file.
const root = mkdtempSync(join(tmpdir(), 'poof-implement-'));
Object.assign(process.env, {
  WORKSPACE_DIR: join(root, 'work'),
  GIT_CONFIG_COUNT: '1',
  GIT_CONFIG_KEY_0: `url.file://${root}/.insteadOf`,
  GIT_CONFIG_VALUE_0: 'https://x-access-token:ghs_testtoken@github.com/',
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const git = (...a: string[]) => execFileSync('git', a, { encoding: 'utf8', stdio: 'pipe' });

async function run(turns: Scenario['turns'], over: Partial<ImplementInvocation> = {}) {
  const runId = randomUUID();
  const scenario: Scenario = { turns, prompts: [], pulls: [] };
  scenarios.set(runId, scenario);

  const seed = join(root, 'seed', runId);
  const remote = join(root, 'owner', `${runId}.git`);
  git('init', '-q', '-b', 'main', seed);
  writeFileSync(join(seed, 'a.js'), 'module.exports = (x) => x.y;\n');
  git('-C', seed, 'add', '-A');
  git('-C', seed, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'base');
  git('clone', '-q', '--bare', seed, remote);

  const events: RunEvent[] = [];
  const inv: ImplementInvocation = {
    runId,
    phase: 'implement',
    agent: { kind: 'claude-code', secretId: 'poof/dev/agents/x' },
    prompt: 'fix it',
    repo: { fullName: `owner/${runId}`, baseBranch: 'main', token: 'ghs_testtoken' },
    branch: 'poof/abc',
    author: { name: 'poof', email: 'poof@example.invalid' },
    ...over,
  };
  for await (const e of implement(inv)) events.push(e);
  const result = events.at(-1) as Extract<RunEvent, { type: 'phase_result' }>;
  return { ...scenario, result, remote, proofs: events.filter((e) => e.type === 'proof') };
}

describe('implement with requireProof', () => {
  it('sends an unconvincing test back to the agent, then opens a PR with the proof', async () => {
    const turns = [
      (cwd: string) => (fix(cwd), test(cwd, '{ y: 1 }', 1), `Guard${SECTION}`),
      (cwd: string) => (test(cwd, 'undefined', 0), `Guard${SECTION}`),
    ];
    const { result, proofs, prompts, pulls, remote } = await run(turns, { requireProof: true });
    expect(result).toMatchObject({ outcome: 'pr_opened', costUsd: 1 });
    expect(proofs.map((p) => p.type === 'proof' && p.ok)).toEqual([false, true]);
    expect(prompts[1]).toContain('also passes on the old code');
    expect(pulls[0].body).toContain('fails on the old code and passes with this change');
    // The pushed branch has the fix, not the old code the test ran on.
    expect(git('-C', remote, 'show', 'poof/abc:a.js')).toContain('?? 0');
  });

  it('opens no PR and pushes nothing when the fix stays unproven', async () => {
    const bad = (cwd: string) => (fix(cwd), `Guard, no test`);
    const { result, pulls, remote } = await run([bad, bad, bad], { requireProof: true });
    expect(result).toMatchObject({ outcome: 'failed', summary: expect.stringContaining('No PR was opened') });
    expect(pulls).toEqual([]);
    expect(git('-C', remote, 'branch', '--list')).not.toContain('poof/abc');
  });

  it('opens no PR when the checks keep failing', async () => {
    const good = (cwd: string) => (fix(cwd), test(cwd, 'undefined', 0), `Guard${SECTION}`);
    const { result, pulls } = await run([good, good, good], { requireProof: true, verify: 'echo broken lint; false' });
    expect(result).toMatchObject({ outcome: 'failed', summary: expect.stringContaining('broken lint') });
    expect(pulls).toEqual([]);
  });

  it('accepts that there is nothing to fix, even if the checks already fail', async () => {
    const turns = [() => 'The database was down; nothing to change.'];
    expect((await run(turns, { requireProof: true, verify: 'false' })).result).toMatchObject({ outcome: 'no_changes' });
  });
});

describe('implement without requireProof', () => {
  it('still opens a PR marked as failing when the checks fail', async () => {
    const turns = [fix, fix, fix].map((f) => (cwd: string) => (f(cwd), 'Change'));
    const { result, proofs, prompts } = await run(turns, { verify: 'false' });
    expect(result).toMatchObject({ outcome: 'pr_opened', verifyOk: false });
    expect(proofs).toEqual([]);
    expect(prompts).toHaveLength(3);
  });
});

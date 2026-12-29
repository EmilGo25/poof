import type { ImplementInvocation, RunEvent } from '@poof/events';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentRunOptions } from './agents/types.js';
import { implement } from './implement.js';

/** What the fake agent does on each turn. */
let turns: Array<(cwd: string) => string>;
const prompts: string[] = [];
const openPullRequest = vi.hoisted(() => vi.fn(async (_: { body: string }) => ({ number: 1, url: 'https://github.com/owner/app/pull/1' })));

vi.mock('./github.js', () => ({ openPullRequest }));
vi.mock('./secrets.js', () => ({ getCredential: async () => 'credential-value' }));
vi.mock('./agents/index.js', () => ({
  newOutcome: () => ({ ok: false, summary: '', costUsd: 0 }),
  getAgent: () => ({
    // oxlint-disable-next-line require-yield
    async *run(o: AgentRunOptions) {
      prompts.push(o.prompt);
      o.outcome.summary = turns.shift()!(o.cwd);
      o.outcome.ok = true;
      o.outcome.costUsd += 0.5;
    },
  }),
}));

const SECTION = '\n\n## Regression test\n- command: `node --test a.test.js`\n- files: `a.test.js`';
const fix = (cwd: string) => writeFileSync(join(cwd, 'a.js'), 'module.exports = (x) => x?.y ?? 0;\n');
const test = (cwd: string, arg: string, want: number) =>
  writeFileSync(join(cwd, 'a.test.js'), `require('node:assert').equal(require('./a.js')(${arg}), ${want});\n`);

let remote: string;
const env = { ...process.env };

beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), 'poof-implement-'));
  remote = join(root, 'remote.git');
  const seed = join(root, 'seed');
  const git = (...a: string[]) => execFileSync('git', a, { stdio: 'pipe' });
  git('init', '-q', '-b', 'main', seed);
  writeFileSync(join(seed, 'a.js'), 'module.exports = (x) => x.y;\n');
  git('-C', seed, 'add', '-A');
  git('-C', seed, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'base');
  git('clone', '-q', '--bare', seed, remote);
  // The worker's GitHub address leads to the local repository.
  Object.assign(process.env, {
    WORKSPACE_DIR: join(root, 'work'),
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: `url.file://${remote}.insteadOf`,
    GIT_CONFIG_VALUE_0: 'https://x-access-token:ghs_testtoken@github.com/owner/app.git',
  });
  prompts.length = 0;
  openPullRequest.mockClear();
});
afterEach(() => {
  process.env = { ...env };
});

async function run(over: Partial<ImplementInvocation> = {}) {
  const events: RunEvent[] = [];
  const inv: ImplementInvocation = {
    runId: '6f1c1f3e-8a51-4b8e-9a8e-0d1f2a3b4c5d',
    phase: 'implement',
    agent: { kind: 'claude-code', secretId: 'poof/dev/agents/x' },
    prompt: 'fix it',
    repo: { fullName: 'owner/app', baseBranch: 'main', token: 'ghs_testtoken' },
    branch: 'poof/abc',
    author: { name: 'poof', email: 'poof@example.invalid' },
    ...over,
  };
  for await (const e of implement(inv)) events.push(e);
  const result = events.at(-1) as Extract<RunEvent, { type: 'phase_result' }>;
  return { result, proofs: events.filter((e) => e.type === 'proof') };
}
const branches = () => execFileSync('git', ['-C', remote, 'branch', '--list'], { encoding: 'utf8' });

describe('implement with requireProof', () => {
  it('sends an unconvincing test back to the agent, then opens a PR with the proof', async () => {
    turns = [
      (cwd) => (fix(cwd), test(cwd, '{ y: 1 }', 1), `Guard${SECTION}`),
      (cwd) => (test(cwd, 'undefined', 0), `Guard${SECTION}`),
    ];
    const { result, proofs } = await run({ requireProof: true });
    expect(result).toMatchObject({ outcome: 'pr_opened', costUsd: 1 });
    expect(proofs.map((p) => p.type === 'proof' && p.ok)).toEqual([false, true]);
    expect(prompts[1]).toContain('also passes on the old code');
    expect(openPullRequest.mock.calls[0][0].body).toContain('fails on the old code and passes with this change');
    // The pushed branch has the fix, not the old code the test ran on.
    expect(execFileSync('git', ['-C', remote, 'show', 'poof/abc:a.js'], { encoding: 'utf8' })).toContain('?? 0');
  });

  it('opens no PR and pushes nothing when the fix stays unproven', async () => {
    const bad = (cwd: string) => (fix(cwd), `Guard, no test`);
    turns = [bad, bad, bad];
    const { result } = await run({ requireProof: true });
    expect(result).toMatchObject({ outcome: 'failed', summary: expect.stringContaining('No PR was opened') });
    expect(openPullRequest).not.toHaveBeenCalled();
    expect(branches()).not.toContain('poof/abc');
  });

  it('opens no PR when the checks keep failing', async () => {
    const good = (cwd: string) => (fix(cwd), test(cwd, 'undefined', 0), `Guard${SECTION}`);
    turns = [good, good, good];
    const { result } = await run({ requireProof: true, verify: 'echo broken lint; false' });
    expect(result).toMatchObject({ outcome: 'failed', summary: expect.stringContaining('broken lint') });
    expect(openPullRequest).not.toHaveBeenCalled();
  });

  it('accepts that there is nothing to fix, even if the checks already fail', async () => {
    turns = [() => 'The database was down; nothing to change.'];
    expect((await run({ requireProof: true, verify: 'false' })).result).toMatchObject({ outcome: 'no_changes' });
  });
});

describe('implement without requireProof', () => {
  it('still opens a PR marked as failing when the checks fail', async () => {
    turns = [fix, fix, fix].map((f) => (cwd: string) => (f(cwd), 'Change'));
    const { result, proofs } = await run({ verify: 'false' });
    expect(result).toMatchObject({ outcome: 'pr_opened', verifyOk: false });
    expect(proofs).toEqual([]);
    expect(prompts).toHaveLength(3);
  });
});

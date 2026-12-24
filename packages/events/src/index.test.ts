import { describe, expect, it } from 'vitest';
import { clip, createSseParser, event, toSse, workerInvocationSchema } from './index.js';

describe('SSE round trip', () => {
  it('parses frames split across arbitrary chunks and skips keep-alives', () => {
    const a = event({ type: 'status', step: 'cloning' });
    const b = event({ type: 'message', text: 'multi\nline' });
    const wire = `: keep-alive\n\n${toSse(a)}${toSse(b)}`;
    const parse = createSseParser();
    const got = [...parse(wire.slice(0, 17)), ...parse(wire.slice(17, 60)), ...parse(wire.slice(60))];
    expect(got).toEqual([a, b]);
  });

  it('drops frames that do not match the schema', () => {
    const parse = createSseParser();
    expect(parse('data: {"type":"nope"}\n\ndata: not json\n\n')).toEqual([]);
  });
});

describe('workerInvocationSchema', () => {
  const valid = {
    runId: '6f1c1f3e-8a51-4b8e-9a8e-0d1f2a3b4c5d',
    phase: 'implement',
    agent: { kind: 'claude-code', secretId: 'poof/dev/agents/abc-123', maxBudgetUsd: 5 },
    prompt: 'add a clear-all button',
    repo: { fullName: 'EmilGo25/form-filler', baseBranch: 'main', token: 'ghs_x' },
    branch: 'poof/6f1c1f3e',
    author: { name: 'poof', email: 'poof@users.noreply.github.com' },
  };
  it('accepts a valid invocation', () => {
    expect(workerInvocationSchema.safeParse(valid).success).toBe(true);
  });
  it('rejects branches outside poof/*', () => {
    expect(workerInvocationSchema.safeParse({ ...valid, branch: 'main' }).success).toBe(false);
  });
  it('only accepts known agents and Poof secret ids', () => {
    expect(workerInvocationSchema.safeParse({ ...valid, agent: { ...valid.agent, kind: 'other' } }).success).toBe(false);
    expect(workerInvocationSchema.safeParse({ ...valid, agent: { ...valid.agent, secretId: 'prod/db-password' } }).success).toBe(false);
  });
  it('accepts a connection check without a repo', () => {
    expect(workerInvocationSchema.safeParse({ runId: valid.runId, phase: 'check', agent: valid.agent }).success).toBe(true);
  });
});

describe('clip', () => {
  it('keeps short strings and clips long ones in the middle', () => {
    expect(clip('abc', 10)).toBe('abc');
    const c = clip('x'.repeat(50) + 'END', 20);
    expect(c.endsWith('END')).toBe(true);
    expect(c).toContain('clipped');
  });
});

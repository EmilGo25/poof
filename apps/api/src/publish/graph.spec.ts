import { currentStage, PUBLISH_KINDS, runState, STAGES, stagesFor } from './graph.js';
import { extractDiff } from './publish.service.js';

const at = (keys: string[], statuses: Record<string, string>) =>
  keys.map((key, position) => ({
    key,
    position,
    status: statuses[key] ?? 'pending',
  }));

describe('publish stage graph', () => {
  it('declares every stage used by every run kind', () => {
    for (const kind of PUBLISH_KINDS) {
      for (const key of stagesFor(kind)) expect(STAGES[key]).toBeDefined();
    }
    expect(stagesFor('rollback', 'qa')).toEqual(['release_qa', 'test_qa']);
  });

  it('unpublishes in an order that stops traffic before data is removed', () => {
    // Deleting the stack removes CloudFront; the final backup runs before the host data goes.
    expect(stagesFor('unpublish')).toEqual(['destroy', 'final_backup', 'take_down', 'cleanup']);
    expect(stagesFor('unpublish').some((k) => STAGES[k].kind === 'gate')).toBe(false);
  });

  it('applies the stack before building (the stack creates the image repository)', () => {
    for (const kind of ['publish', 'release'] as const) {
      const s = stagesFor(kind);
      expect(s.indexOf('apply')).toBeLessThan(s.indexOf('build'));
      expect(s.indexOf('approval')).toBeLessThan(s.indexOf('apply'));
      expect(s.indexOf('release_qa')).toBeLessThan(s.indexOf('promote'));
      expect(s.indexOf('promote')).toBeLessThan(s.indexOf('release_prod'));
    }
  });

  it('only lets a stage skip stages that come after it', () => {
    for (const kind of ['publish', 'release'] as const) {
      const s = stagesFor(kind);
      for (const key of s) {
        for (const skipped of STAGES[key].mayskip ?? []) {
          if (s.includes(skipped))
            expect(s.indexOf(skipped)).toBeGreaterThan(s.indexOf(key));
        }
      }
    }
  });

  it('derives the run state from its stages', () => {
    const keys = stagesFor('publish');
    expect(runState(at(keys, {}))).toBe('running');
    expect(
      runState(
        at(keys, {
          repo_access: 'passed',
          proposal: 'passed',
          log_check: 'passed',
          preview: 'passed',
          approval: 'waiting',
        }),
      ),
    ).toBe('awaiting_approval');
    expect(
      runState(
        at(keys, {
          repo_access: 'passed',
          proposal: 'passed',
          log_check: 'passed',
          preview: 'passed',
          approval: 'failed',
        }),
      ),
    ).toBe('rejected');
    expect(runState(at(keys, { repo_access: 'failed' }))).toBe('failed');
    expect(runState(at(keys, { repo_access: 'waiting' }))).toBe('waiting');
    expect(
      runState(
        at(
          keys,
          Object.fromEntries(
            keys.map((k) => [k, k === 'merge' ? 'skipped' : 'passed']),
          ),
        ),
      ),
    ).toBe('live');
  });

  it('picks the first stage that is neither passed nor skipped', () => {
    const s = at(['a', 'b', 'c'], { a: 'passed', b: 'skipped' });
    expect(currentStage(s)?.key).toBe('c');
  });
});

describe('extractDiff', () => {
  it('keeps the stack diff and hides the account id', () => {
    const log =
      'npm noise\nStack PoofProject-dev-app\nResources\n[+] arn:aws:ecr:eu-north-1:123456789012:x\n\n✨  Number of stacks with differences: 1\nmore noise';
    const d = extractDiff(log);
    expect(d.startsWith('Stack PoofProject-dev-app')).toBe(true);
    expect(d).toContain('Number of stacks with differences: 1');
    expect(d).not.toContain('123456789012');
    expect(d).not.toContain('noise');
  });
});

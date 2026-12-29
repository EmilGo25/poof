import { phaseOf } from './phase.js';

const at = (min: number) => new Date(min * 60_000);
const open = { status: 'open', lastSeen: at(10) };

describe('phaseOf', () => {
  it.each([
    [null, null, 'new'],
    ['implementing', null, 'fixing'],
    ['awaiting_code_approval', null, 'review'],
    ['no_changes', null, 'fix_failed'],
    ['merged', null, 'releasing'],
    ['merged', { runId: 'r', state: 'awaiting_promotion', shippedAt: null }, 'promote'],
    ['merged', { runId: 'r', state: 'failed', shippedAt: null }, 'release_failed'],
    ['merged', { runId: 'r', state: 'live', shippedAt: at(20) }, 'shipped'],
    ['merged', { runId: 'r', state: 'live', shippedAt: at(5) }, 'returned'],
  ])('%s with release %o → %s', (state, release, phase) => {
    expect(phaseOf(open, state ? { state } : null, release)).toBe(phase);
  });

  it.each([
    ['running', false, 'testing'],
    ['awaiting_review', false, 'review'],
    ['failed', false, 'stopped'],
    ['running', true, 'releasing'],
  ])('in_qa with a %s fix run (approved: %s) → %s', (state, approved, phase) => {
    expect(phaseOf(open, { state: 'in_qa' }, null, { state, approved })).toBe(phase);
  });

  it("puts the owner's decision first", () => {
    expect(phaseOf({ ...open, status: 'ignored' }, { state: 'implementing' }, null)).toBe('ignored');
  });
});

import { combineChecks } from './github.service.js';

describe('combineChecks', () => {
  it('is none when there is nothing', () => expect(combineChecks([], null)).toBe('none'));
  it('fails on any failing run or status', () => {
    expect(combineChecks([{ status: 'completed', conclusion: 'failure' }], null)).toBe('failure');
    expect(combineChecks([], 'error')).toBe('failure');
  });
  it('is pending while anything runs', () => {
    expect(combineChecks([{ status: 'in_progress', conclusion: null }], 'success')).toBe('pending');
  });
  it('succeeds when all completed without failures (skipped/neutral ok)', () => {
    expect(
      combineChecks(
        [
          { status: 'completed', conclusion: 'success' },
          { status: 'completed', conclusion: 'skipped' },
        ],
        'success',
      ),
    ).toBe('success');
  });
});

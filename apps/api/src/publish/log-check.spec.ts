import { describeLogCheck, LOG_REPORT_HEADING, parseLogCheck } from './log-check.js';
import { PROPOSAL_PROMPT } from './proposal.js';

describe('parseLogCheck', () => {
  it('reads the report, gaps first, and ignores the rest of the summary', () => {
    const c = parseLogCheck(
      [
        '# Make deployable', '- [missing] critical: not in the section', '',
        '## Error logging',
        '- [ok] critical: server.ts: startup failure',
        '- [added] high: api/fill/route.ts: failed model call',
        'some prose',
        '* [MISSING] High: jobs/sync.ts: vendored code',
        '## Notes', '- [missing] high: not in the section either',
      ].join('\n'),
    );
    expect(c).toMatchObject({ reported: true, warn: true });
    expect(c.items.map((i) => `${i.status} ${i.severity} ${i.text}`)).toEqual([
      'missing high jobs/sync.ts: vendored code',
      'added high api/fill/route.ts: failed model call',
      'ok critical server.ts: startup failure',
    ]);
    expect(describeLogCheck(c)).toBe('warning: 1 not logged, 1 added, 1 already logged');
  });

  it('does not warn when everything is logged', () => {
    const c = parseLogCheck('## Error logging\r\n- [added] high: a.ts: x\r\n');
    expect(c.warn).toBe(false);
    expect(describeLogCheck(c)).toBe('1 added');
  });

  it('warns, rather than passing silently, when there is no readable report', () => {
    for (const s of [null, '', '# Done', '## Error logging\nAll good!']) {
      const c = parseLogCheck(s);
      expect(c).toEqual({ reported: false, items: [], warn: true });
      expect(describeLogCheck(c)).toContain('warning');
    }
  });

  it('never lets the item limit hide a gap', () => {
    const c = parseLogCheck(`## Error logging\n${'- [ok] high: x\n'.repeat(60)}- [missing] critical: y`);
    expect(c.items).toHaveLength(50);
    expect(c.items[0]).toMatchObject({ status: 'missing', text: 'y' });
  });

  it('reads the example the prompt gives the agent', () => {
    expect(PROPOSAL_PROMPT).toContain(`## ${LOG_REPORT_HEADING}`);
    const c = parseLogCheck(PROPOSAL_PROMPT.replace(/^ +/gm, ''));
    expect(c.items.map((i) => i.status)).toEqual(['missing', 'added', 'ok']);
    expect(PROPOSAL_PROMPT.length).toBeLessThan(20_000); // the worker's limit
  });
});

import { findErrors } from './log-errors.js';
import { lambdaLines } from './log-source.js';

const record = (o: object) => lambdaLines({ ts: 1, text: JSON.stringify(o) });

describe('lambdaLines', () => {
  it('gives the same incident as the same error on the projects host', () => {
    const printed = "⨯ TypeError: Cannot read properties of undefined (reading 'id')\n    at handler (/app/server.js:1:2)";
    const host = findErrors(printed.split('\n').map((text) => ({ ts: 1, text })));
    const lambda = findErrors(record({ timestamp: 't', level: 'ERROR', message: printed, requestId: 'r' }));
    expect(lambda).toEqual(host);
    expect(lambda).toHaveLength(1);
  });

  it("reads the app's own JSON lines and errors logged as objects", () => {
    expect(findErrors(record({ level: 'ERROR', message: '{"level":"error","errorType":"PayError","message":"declined"}' }))).toMatchObject([
      { errorType: 'PayError', message: 'declined' },
    ]);
    expect(findErrors(record({ level: 'ERROR', errorType: 'RangeError', errorMessage: 'x', stackTrace: [] }))).toMatchObject([{ errorType: 'RangeError' }]);
  });

  it("drops Lambda's own records, except a failed start", () => {
    expect(record({ level: 'INFO', type: 'platform.invokeSummary', record: { status: 'failure' } })).toEqual([]);
    expect(record({ level: 'INFO', type: 'platform.initReport', record: { status: 'success' } })).toEqual([]);
    expect(findErrors(record({ level: 'WARN', type: 'platform.initReport', record: { status: 'failure', errorType: 'Application.InitCodeError' } }))).toMatchObject([
      { errorType: 'StartFailed', message: 'the app failed to start on Lambda: Application.InitCodeError' },
    ]);
  });

  it('passes on what is not a record', () => {
    expect(lambdaLines({ ts: 1, text: 'a\nb' })).toEqual([{ ts: 1, text: 'a' }, { ts: 1, text: 'b' }]);
  });
});

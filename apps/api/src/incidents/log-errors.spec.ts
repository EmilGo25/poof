import { findErrors, redact } from './log-errors.js';

const lines = (text: string, ts = 1000) => text.split('\n').map((t, i) => ({ ts: ts + i, text: t }));

describe('findErrors', () => {
  it('puts a Node stack trace, one event per line, back together', () => {
    const [e, ...rest] = findErrors(
      lines(`GET /pay 200
/app/pay.js:10
    throw new Error('x')
    ^

TypeError: Cannot read properties of undefined (reading 'total')
    at pay (/app/pay.js:10:5)
    at async handler (/app/server.js:3:1) {
  [cause]: Error: no cart
      at cart (/app/cart.js:1:1)
}
GET / 200`),
    );
    expect(rest).toEqual([]);
    expect(e).toMatchObject({ errorType: 'TypeError', message: "TypeError: Cannot read properties of undefined (reading 'total')" });
    expect(e.excerpt).toContain('no cart');
    expect(e.excerpt).toContain('GET /pay 200');
    expect(e.excerpt).not.toContain('GET / 200');
  });

  it('groups repeats, whatever the prefix, ids and numbers', () => {
    const [a, b, c] = findErrors([
      ...lines(' ⨯ Error: order 12 not found\n    at x (a.js:1:1)'),
      ...lines('\u001b[31mError: order 97 not found\u001b[0m', 9000),
      ...lines('2026-12-29T10:00:00.000Z Error: order 5 not found', 12000),
    ]);
    expect(b.fingerprint).toBe(a.fingerprint);
    expect(c.fingerprint).toBe(a.fingerprint);
  });

  it('reads the error at the end of a Python traceback', () => {
    const got = findErrors(lines('Traceback (most recent call last):\n  File "a.py", line 3, in f\n    int("x")\nValueError: invalid literal\nINFO ok'));
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({ errorType: 'ValueError', message: 'ValueError: invalid literal' });
  });

  it('reads JSON lines by level', () => {
    const got = findErrors([
      { ts: 1, text: JSON.stringify({ level: 30, msg: 'Error: not really' }) },
      { ts: 2, text: JSON.stringify({ level: 50, err: { type: 'DbError', message: 'lost connection', stack: 'DbError: lost\n  at q' }, msg: 'query' }) },
      { ts: 3, text: JSON.stringify({ level: 'error', message: 'payment failed' }) },
    ]);
    expect(got.map((e) => [e.errorType, e.message])).toEqual([
      ['DbError', 'lost connection'],
      ['LoggedError', 'payment failed'],
    ]);
  });

  it('ignores lines that only mention errors', () => {
    expect(findErrors(lines('compiled with 0 errors\nGET /error 200\nno error found\n    at orphan (x.js:1:1)\n  [cause]: Error: tail of an earlier read'))).toEqual([]);
  });
});

describe('redact', () => {
  it('removes credentials and emails', () => {
    const out = redact(
      `key sk-ant-api03-${'a'.repeat(30)} Bearer abcdefghijkl postgresql://app:hunter22@db/x {"password":"letmein99"} API_KEY=abcd1234 from jo@example.com`,
    );
    for (const s of ['sk-ant', 'abcdefghijkl', 'hunter22', 'letmein99', 'abcd1234', 'jo@example']) expect(out).not.toContain(s);
  });
});

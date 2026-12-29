import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { sh } from './exec.js';
import { isTestFile, parseTest, prove } from './prove.js';

const SUMMARY = 'Handle empty carts\n\n## Regression test\n- command: `node --test test/total.test.js`\n- files: `test/total.test.js`';
const OLD = 'exports.total = (cart) => cart.items.length;\n';
const FIXED = 'exports.total = (cart) => cart?.items?.length ?? 0;\n';
const TEST = `const { test } = require('node:test');
const assert = require('node:assert');
const { total } = require('../src/total.js');
test('empty cart', () => assert.equal(total(undefined), 0));
`;

let cwd: string;
const git = (...a: string[]) => execFileSync('git', a, { cwd, encoding: 'utf8' });
const write = (path: string, text: string) => {
  mkdirSync(dirname(join(cwd, path)), { recursive: true });
  writeFileSync(join(cwd, path), text);
};
const read = (path: string) => readFileSync(join(cwd, path), 'utf8');
const run = (summary = SUMMARY, timeoutMs?: number) => prove({ cwd, summary, secrets: [], timeoutMs });

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'poof-prove-'));
  git('init', '-q');
  git('config', 'user.name', 't');
  git('config', 'user.email', 't@example.invalid');
  write('src/total.js', OLD);
  write('.gitignore', 'node_modules\n');
  git('add', '-A');
  git('commit', '-qm', 'base');
  write('node_modules/keep.txt', 'installed');
});

describe('prove', () => {
  it('accepts a test that fails on the old code and passes on the fix, and restores the tree', async () => {
    write('src/total.js', FIXED);
    write("src/it's new.js", '// added\n');
    write('test/total.test.js', `${TEST}require('node:fs').writeFileSync('leftover.txt', 'x');\n`);
    const p = await run();
    expect(p).toMatchObject({ ok: true, reason: '', command: 'node --test test/total.test.js' });
    expect(p!.oldOutput).toContain('Cannot read properties of undefined');
    expect(read('src/total.js')).toBe(FIXED);
    expect(existsSync(join(cwd, "src/it's new.js"))).toBe(true);
    expect(existsSync(join(cwd, 'leftover.txt'))).toBe(false);
    expect(existsSync(join(cwd, 'node_modules/keep.txt'))).toBe(true);
  });

  it('refuses a test that passes on the old code too', async () => {
    write('src/total.js', FIXED);
    write('test/total.test.js', TEST.replace('total(undefined), 0', 'total({ items: [1] }), 1'));
    expect(await run()).toMatchObject({ ok: false, reason: expect.stringContaining('also passes on the old code') });
    expect(read('src/total.js')).toBe(FIXED);
  });

  it('refuses a test that fails on the old code only because its import is new', async () => {
    write('src/safe.js', FIXED);
    write('test/total.test.js', TEST.replace('total.js', 'safe.js'));
    expect(await run()).toMatchObject({ ok: false, reason: expect.stringContaining('something is missing') });
    expect(existsSync(join(cwd, 'src/safe.js'))).toBe(true);
  });

  it('refuses a test that fails with the fix, is flaky, or hangs', async () => {
    write('src/total.js', FIXED);
    write('test/total.test.js', TEST.replace('), 0)', '), 5)'));
    expect(await run()).toMatchObject({ ok: false, reason: expect.stringContaining('fails with the fix') });
    // Passes on its first run only.
    const flag = join(cwd, 'node_modules/ran');
    write('test/total.test.js', `const fs = require('node:fs'); if (fs.existsSync('${flag}')) process.exit(1); fs.writeFileSync('${flag}', '');`);
    expect(await run()).toMatchObject({ ok: false, reason: expect.stringContaining('not reliable') });
    write('test/total.test.js', 'setInterval(() => {}, 1000);');
    expect(await run(SUMMARY, 700)).toMatchObject({ ok: false, reason: expect.stringContaining('too long') });
  });

  it('refuses a missing section, files outside the change, and a change with no fix', async () => {
    expect(await run()).toBeNull(); // nothing changed
    write('test/total.test.js', TEST);
    expect(await run()).toMatchObject({ ok: false, reason: expect.stringContaining('no fix') });
    write('src/total.js', FIXED);
    expect(await run('Fixed it')).toMatchObject({ ok: false, reason: expect.stringContaining('no "## Regression test"') });
    expect(await run(SUMMARY.replace('files: `test/', 'files: `other/'))).toMatchObject({ reason: expect.stringContaining('other/total.test.js') });
  });
});

describe('parseTest', () => {
  it('reads the last section, with or without code marks', () => {
    expect(parseTest(SUMMARY)).toEqual({ command: 'node --test test/total.test.js', files: ['test/total.test.js'] });
    expect(parseTest('## Regression test\n- **command:** npm test -- a.test.ts\n- **files:** ./a.test.ts, `b.test.ts`\n\nDone.')).toEqual({
      command: 'npm test -- a.test.ts',
      files: ['a.test.ts', 'b.test.ts'],
    });
    expect(parseTest('no section\n- command: x\n- files: y')).toBeNull();
  });
});

describe('isTestFile', () => {
  it('tells tests and package files from source', () => {
    for (const f of ['test/a.js', 'src/a.test.ts', 'src/__tests__/a.ts', 'tests/test_a.py', 'package.json', 'vitest.config.ts']) expect(isTestFile(f)).toBe(true);
    for (const f of ['src/latest/a.ts', 'src/contest.ts', 'src/pay.ts', 'app/testimonials/page.tsx']) expect(isTestFile(f)).toBe(false);
  });
});

describe('sh', () => {
  it('stops everything a command started when it times out', async () => {
    const started = Date.now();
    const r = await sh('sleep 20 & sleep 20', { cwd, timeoutMs: 300 });
    expect(r.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(5000);
  });
});

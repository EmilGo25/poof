import type { RunEvent } from '@poof/events';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Recording } from './recorder.js';
import { readPlan, replay } from './replay.js';

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

const APP = (guard: string) => `
const http = require('node:http');
http.createServer((q, r) => {
  if (q.url === '/total') {
    try { const cart = undefined; r.end(String(cart${guard}.total)); } catch { r.statusCode = 500; r.end(); }
    return;
  }
  r.setHeader('content-type', 'text/html');
  r.end('<h1>Cart</h1><button onclick="fetch(\\'/total\\')">Check out</button><img src="https://example.com/x.png">');
}).listen(process.env.PORT);
`;

/** A repo whose HEAD has the bug and whose working tree has the fix. */
function repo(plan: unknown): string {
  const cwd = mkdtempSync(join(tmpdir(), 'poof-replay-'));
  dirs.push(cwd);
  const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], { cwd });
  git('init', '-q');
  writeFileSync(join(cwd, 'app.js'), APP(''));
  git('add', '-A');
  git('commit', '-qm', 'base');
  writeFileSync(join(cwd, '.git/info/exclude'), '/.poof-replay.json\n');
  writeFileSync(join(cwd, 'app.js'), APP('?'));
  writeFileSync(join(cwd, '.poof-replay.json'), typeof plan === 'string' ? plan : JSON.stringify(plan));
  return cwd;
}
const plan = { start: 'node app.js', open: '/', steps: [{ click: 'text=Check out' }] };

async function play(cwd: string, shots?: Array<Partial<Recording>>) {
  const seen: string[] = [];
  const recorder = vi.fn(async (): Promise<Recording> => {
    seen.push(readFileSync(join(cwd, 'app.js'), 'utf8') === APP('?') ? 'fixed' : 'old');
    return { mime: 'video/webm', data: Buffer.from('v'), problems: [], ...shots!.shift() };
  });
  const events: RunEvent[] = [];
  for await (const e of replay({ cwd, secrets: [], testFiles: [], recorder: shots && recorder })) events.push(e);
  expect(readFileSync(join(cwd, 'app.js'), 'utf8')).toBe(APP('?')); // the fix is back
  return { events, seen };
}

describe('replay', () => {
  it('records the old code first, then the fix', async () => {
    const { events, seen } = await play(repo(plan), [{ problems: ['GET /total → 500'] }, {}]);
    expect(seen).toEqual(['old', 'fixed']);
    expect(events).toMatchObject([
      { type: 'clip', version: 'old', problems: ['GET /total → 500'] },
      { type: 'clip', version: 'fixed', problems: [] },
    ]);
  });

  it.each([
    ['the old code shows no error', [{}], "didn't show the error"],
    ['the fix shows the same error', [{ problems: ['a'] }, { problems: ['a'] }], 'same problem'],
    ['the steps no longer work with the fix', [{ problems: ['a'] }, { stuckAt: 'click #x' }], 'stuck at: click #x'],
  ])('shows no clip when %s', async (_, shots, reason) => {
    expect((await play(repo(plan), shots)).events).toMatchObject([{ type: 'no_clip', reason: expect.stringContaining(reason) }]);
  });

  it('gives the reason when there is nothing to replay', async () => {
    expect(await readPlan(repo({ none: 'a nightly job' }))).toEqual({ none: 'a nightly job' });
    expect(await readPlan(repo('{'))).toEqual({ none: expect.stringContaining('not valid JSON') });
    expect(await readPlan(tmpdir())).toEqual({ none: 'the agent described no replay' });
  });

  it('only opens pages of the app', async () => {
    for (const bad of [{ ...plan, open: 'https://example.com' }, { ...plan, open: '//example.com' }, { ...plan, steps: [{ goto: 'file:///etc/passwd' }] }]) {
      expect(await readPlan(repo(bad))).toEqual({ none: expect.stringContaining('not valid') });
    }
  });
});

// Needs `npx playwright-core install --only-shell chromium`. CI installs it, and must not skip this.
const hasBrowser = await chromium.launch().then(
  (b) => b.close().then(() => true),
  () => false,
);
describe.skipIf(!process.env.CI && !hasBrowser)('recording in a real browser', () => {
  it('films the error and the fix', async () => {
    const { events } = await play(repo(plan));
    expect(events).toMatchObject([
      { type: 'clip', version: 'old', mime: 'video/webm', problems: ['GET /total → 500'] },
      { type: 'clip', version: 'fixed', mime: 'video/webm', problems: [] },
    ]);
    for (const e of events) if (e.type === 'clip') expect(Buffer.from(e.data, 'base64').subarray(0, 4).toString('hex')).toBe('1a45dfa3'); // WebM
  });

  it("says why when the app doesn't start", async () => {
    const { events } = await play(repo({ ...plan, start: 'echo no database; exit 1' }));
    expect(events).toMatchObject([{ type: 'no_clip', reason: expect.stringMatching(/stopped while starting[^]*no database/) }]);
  });
});

import { MAX_CLIP_BYTES } from '@poof/events';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Browser, type Page } from 'playwright-core';
import { childEnv, redact, sh } from './exec.js';
import type { ReplayPlan, ReplayStep } from './replay.js';

const SIZE = { width: 1280, height: 720 };
const SETUP_MS = 5 * 60_000;
const START_MS = 90_000;
const STEP_MS = 10_000;
/** Long enough to see each step, short enough for a short clip. */
const PAUSE_MS = 700;

export interface Recording {
  mime: 'video/webm' | 'image/jpeg';
  data: Buffer;
  /** What went wrong on screen. */
  problems: string[];
  /** The step that couldn't be done, if any. The clip ends there. */
  stuckAt?: string;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.on('error', reject);
    s.listen(0, () => {
      const { port } = s.address() as AddressInfo;
      s.close(() => resolve(port));
    });
  });
}

/** Starts the app in its own process group and waits until it answers, with any status. */
async function startApp(o: { cwd: string; secrets: string[]; plan: ReplayPlan }): Promise<{ origin: string; stop: () => void }> {
  const port = await freePort();
  const origin = `http://localhost:${port}`;
  const child = spawn('bash', ['-lc', o.plan.start], {
    cwd: o.cwd,
    env: childEnv({ PORT: String(port) }),
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
  let output = '';
  const onData = (d: Buffer) => (output = (output + d.toString()).slice(-4000));
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);
  let exited = false;
  child.on('error', () => (exited = true));
  child.on('exit', () => (exited = true));
  const stop = () => {
    try {
      process.kill(-child.pid!, 'SIGKILL');
    } catch {
      /* already gone */
    }
  };
  const until = Date.now() + START_MS;
  while (Date.now() < until && !exited) {
    try {
      await fetch(origin, { redirect: 'manual', signal: AbortSignal.timeout(30_000) });
      return { origin, stop };
    } catch {
      await sleep(250);
    }
  }
  stop();
  const why = exited ? 'the app stopped while starting' : "the app didn't answer on $PORT";
  throw new Error(`${why}:\n${redact(output, o.secrets).slice(-800)}`);
}

const describe = (s: ReplayStep): string => {
  const [action, value] = Object.entries(s)[0];
  return `${action} ${value}`;
};

async function perform(page: Page, origin: string, s: ReplayStep): Promise<void> {
  if ('wait' in s) return page.waitForTimeout(s.wait);
  if ('goto' in s) return void (await page.goto(origin + s.goto, { waitUntil: 'load' }));
  if ('press' in s) return page.keyboard.press(s.press);
  const target = page.locator('click' in s ? s.click : s.fill).first();
  await target.scrollIntoViewIfNeeded();
  // Headless recordings have no mouse pointer, so outline what is about to be used.
  await target.evaluate("e => { const o = e.style.outline; e.style.outline = '3px solid #f59e0b'; setTimeout(() => { e.style.outline = o }, 600) }");
  await page.waitForTimeout(400);
  if ('click' in s) await target.click();
  else await target.fill(s.with);
}

/** Poof's own strip at the bottom of the page: many errors leave no trace on screen. */
async function banner(page: Page, text: string): Promise<void> {
  await page
    .evaluate(
      `(t => { const id = '__poof_banner'; const b = document.getElementById(id) ?? document.documentElement.appendChild(Object.assign(document.createElement('div'), { id }));
        b.textContent = t; b.style.cssText = 'position:fixed;left:0;right:0;bottom:0;z-index:2147483647;padding:10px 16px;background:#b91c1c;color:#fff;font:600 15px system-ui,sans-serif' })(${JSON.stringify(text)})`,
    )
    .catch(() => undefined);
}

async function film(browser: Browser, origin: string, plan: ReplayPlan, video: boolean): Promise<Recording> {
  const dir = await mkdtemp(join(tmpdir(), 'poof-clip-'));
  const context = await browser.newContext({ viewport: SIZE, serviceWorkers: 'block', ...(video ? { recordVideo: { dir, size: SIZE } } : {}) });
  try {
    context.setDefaultTimeout(STEP_MS);
    // The page may only talk to the app. A replay must never act on a real service.
    await context.route(
      (url) => url.origin !== origin,
      (route) => route.abort(),
    );
    await context.routeWebSocket(
      (url) => url.host !== new URL(origin).host,
      (ws) => void ws.close(),
    );
    const page = await context.newPage();
    const problems: string[] = [];
    const problem = (p: string) => void (!problems.includes(p) && problems.push(p));
    page.on('response', (r) => {
      const url = new URL(r.url());
      if (r.status() >= 500 && url.origin === origin) problem(`${r.request().method()} ${url.pathname} → ${r.status()}`);
    });
    page.on('requestfailed', (r) => {
      // The app died on it: no response at all. (The browser also drops requests on navigation.)
      if (new URL(r.url()).origin === origin && /EMPTY_RESPONSE|CONNECTION_(RESET|REFUSED)/.test(r.failure()?.errorText ?? ''))
        problem(`${r.method()} ${new URL(r.url()).pathname} → no answer`);
    });
    page.on('pageerror', (e) => problem(`Page error: ${e.message.slice(0, 200)}`));

    const look = async () => {
      await page.waitForTimeout(PAUSE_MS);
      const text = plan.failureText;
      if (text && (await page.getByText(text).first().isVisible().catch(() => false))) problem(`“${text}” is shown`);
      if (problems.length) await banner(page, problems.at(-1)!);
    };
    let stuckAt: string | undefined;
    for (const step of [{ goto: plan.open }, ...plan.steps]) {
      try {
        await perform(page, origin, step);
      } catch (e) {
        stuckAt = `${describe(step)} (${(e as Error).message.split('\n')[0]})`;
      }
      await look();
      if (stuckAt) break;
    }
    await page.waitForTimeout(1500);

    const still = await page.screenshot({ type: 'jpeg', quality: 80 });
    const film = page.video();
    await context.close(); // finishes the video file
    if (film) {
      const data = await readFile(await film.path());
      if (data.length > 0 && data.length <= MAX_CLIP_BYTES) return { mime: 'video/webm', data, problems, stuckAt };
    }
    return { mime: 'image/jpeg', data: still, problems, stuckAt };
  } finally {
    await context.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
}

/** Starts the app, plays the plan in a headless browser and records it: a video, or else a screenshot. */
export async function record(o: { cwd: string; secrets: string[]; plan: ReplayPlan }): Promise<Recording> {
  if (o.plan.setup) {
    const r = await sh(o.plan.setup, { cwd: o.cwd, secrets: o.secrets, timeoutMs: SETUP_MS });
    if (r.code !== 0) throw new Error(`the replay's setup failed:\n${r.output.slice(-800)}`);
  }
  const attempt = async (video: boolean): Promise<Recording | null> => {
    const app = await startApp(o);
    try {
      // No sandbox: the microVM is the sandbox, and the page is the repo's own code, which already runs here.
      const browser = await chromium.launch({ args: ['--no-sandbox', '--disable-dev-shm-usage'], env: childEnv() as Record<string, string> });
      try {
        return await film(browser, app.origin, o.plan, video);
      } catch (e) {
        if (video) return null;
        throw e;
      } finally {
        await browser.close();
      }
    } finally {
      app.stop();
    }
  };
  // When recording fails, a fresh app and page give a screenshot of the same thing.
  return (await attempt(true)) ?? (await attempt(false))!;
}

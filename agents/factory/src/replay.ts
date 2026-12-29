import { event, type RunEvent } from '@poof/events';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { versions } from './prove.js';
import { record, type Recording } from './recorder.js';

/** Written by the agent in the repository root, and kept out of git. */
export const REPLAY_FILE = '.poof-replay.json';

const browsers = process.env.PLAYWRIGHT_BROWSERS_PATH;
const TRY = `${browsers ? `PLAYWRIGHT_BROWSERS_PATH=${browsers} ` : ''}node ${fileURLToPath(new URL('./replay-cli.js', import.meta.url))}`;

/** Appended to the agent's instructions for fixes of production errors (D42). */
export const REPLAY_INSTRUCTIONS = `
Poof also records a short clip of the error for the owner: it starts the app on the old code, replays the
error in a browser, then repeats the same steps with your fix. Describe the replay in ${REPLAY_FILE} in the
repository root (Poof keeps it out of the pull request):

{
  "setup": "npm run build",
  "start": "npm run dev",
  "open": "/cart",
  "steps": [{ "fill": "#qty", "with": "0" }, { "click": "text=Check out" }, { "wait": 1000 }],
  "failureText": "Something went wrong"
}

- "start" must listen on the port in $PORT (pass it on if the app doesn't read it). "setup" is optional and runs before it, on each version.
- "steps" is optional: at most 12 of click, fill, press, goto (a path) and wait (ms), with Playwright selectors.
- The old code must visibly fail: a 5xx response, an error the page doesn't catch, or "failureText" (optional) appearing. The fix must not.
- For an error in an API route no page uses, "open" can be that route.
- Use made-up data, never values from the logs. If the app needs a secret to start, set a dummy value inside
  "start". No databases or outside services are available, and the browser can't reach other hosts.
- Try it on the current code with: ${TRY}
- Don't change the app to make the replay work. If the error has nothing to show in a browser, or two tries don't
  work, write { "none": "<the reason, in one sentence>" } instead.`;

const path = z.string().regex(/^\/(?!\/)/).max(500);
const selector = z.string().min(1).max(300);
const stepSchema = z.union([
  z.strictObject({ click: selector }),
  z.strictObject({ fill: selector, with: z.string().max(2000) }),
  z.strictObject({ press: z.string().min(1).max(40) }),
  z.strictObject({ goto: path }),
  z.strictObject({ wait: z.number().min(0).max(5000) }),
]);
export type ReplayStep = z.infer<typeof stepSchema>;

const planSchema = z.strictObject({
  setup: z.string().min(1).max(500).optional(),
  start: z.string().min(1).max(500),
  open: path,
  steps: z.array(stepSchema).max(12).default([]),
  failureText: z.string().min(1).max(200).optional(),
});
export type ReplayPlan = z.infer<typeof planSchema>;

/** The agent's plan, or why there is none. */
export async function readPlan(cwd: string): Promise<{ plan: ReplayPlan } | { none: string }> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(join(cwd, REPLAY_FILE), 'utf8'));
  } catch (e) {
    return { none: (e as NodeJS.ErrnoException).code === 'ENOENT' ? 'the agent described no replay' : 'the replay description is not valid JSON' };
  }
  const none = z.object({ none: z.string().min(1) }).safeParse(raw);
  if (none.success) return { none: none.data.none.slice(0, 500) };
  const plan = planSchema.safeParse(raw);
  if (plan.success) return { plan: plan.data };
  const issue = plan.error.issues[0];
  return { none: `the replay description is not valid (${issue.path.join('.') || 'file'}: ${issue.message})` };
}

/**
 * Records the error on the old code and the same steps on the fix. Yields two `clip` events, or one
 * `no_clip` with the reason: a clip is a help for the review, so nothing here fails the run.
 */
export async function* replay(o: {
  cwd: string;
  secrets: string[];
  testFiles: string[];
  recorder?: typeof record;
}): AsyncGenerator<RunEvent> {
  const recorder = o.recorder ?? record;
  const no = (reason: string) => event({ type: 'no_clip', reason });
  const read = await readPlan(o.cwd);
  if ('none' in read) return yield no(read.none);

  let code: Awaited<ReturnType<typeof versions>> = null;
  try {
    code = await versions(o);
    if (!code) return;
    const shoot = (): Promise<Recording> => recorder({ cwd: o.cwd, secrets: o.secrets, plan: read.plan });
    await code.toOld();
    const old = await shoot();
    if (!old.problems.length) return yield no("the replay didn't show the error on the old code");
    await code.restore();
    const fixed = await shoot();
    if (fixed.stuckAt) return yield no(`with the fix, the replay got stuck at: ${fixed.stuckAt}`);
    // Also there with the fix, so not this bug: the app may be missing something in the workspace.
    const cured = old.problems.filter((p) => !fixed.problems.includes(p));
    if (!cured.length) return yield no('the replay shows the same problem with and without the fix');
    for (const [version, r] of [['old', old], ['fixed', fixed]] as const) {
      yield event({ type: 'clip', version, mime: r.mime, data: r.data.toString('base64'), problems: r.problems });
    }
  } catch (e) {
    yield no((e as Error).message.slice(0, 1000));
  } finally {
    await code?.restore();
  }
}

import { sh } from './exec.js';

/** Appended to the agent's instructions when a fix must be proven (D40). `parseTest` reads the section. */
export const PROOF_INSTRUCTIONS = `
This change fixes a production error, so it needs a regression test. Poof runs your test on your fix,
where it must pass, and on the old code with only your test files added, where it must fail because of the bug.
- Test the behavior that broke, through code that already exists in the old version. A test that fails on the
  old code only because it imports something you added proves nothing.
- Use the project's own test setup. If it has none, write a standalone test for the runtime's built-in runner
  (for Node.js: node --test). Don't add a test framework or any other dependency.
- The test must run on its own, without network access, secrets or a running server, and exit with a non-zero code on failure.
- If you change nothing because there is nothing to fix in the code, no test is needed.
End your summary with exactly this section, with the command that runs only this test from the repository root:

## Regression test
- command: \`node --test test/example.test.js\`
- files: \`test/example.test.js\``;

const TIMEOUT_MS = 10 * 60_000;

export interface Proof {
  ok: boolean;
  reason: string;
  command: string;
  files: string[];
  fixedOutput: string;
  oldOutput: string;
}

/** The test the agent named in its summary. */
export function parseTest(summary: string): { command: string; files: string[] } | null {
  const section = summary.split(/^#+\s*Regression test\s*$/im).at(-1);
  if (section === undefined || section === summary) return null;
  const field = (name: string) => new RegExp(`^\\s*[-*]\\s*\\**${name}:?\\**:?\\s*(.+)$`, 'im').exec(section)?.[1].trim();
  const command = field('command')?.replace(/^(`+)(.*)\1$/, '$2').trim();
  const files = (field('files') ?? '')
    .split(',')
    .map((f) => f.replaceAll('`', '').trim().replace(/^\.\//, ''))
    .filter(Boolean);
  return command && command.length <= 500 && files.length ? { command, files } : null;
}

/** Files that support a test rather than being the fix; they stay when the old code is tested. */
export function isTestFile(path: string): boolean {
  return (
    /(^|\/)(tests?|__tests__|__mocks__|e2e|spec|fixtures|__fixtures__)\//i.test(path) ||
    /[._-](test|spec)\.\w+$/i.test(path) ||
    /(^|\/)(test_\w+\.py|conftest\.py)$/.test(path) ||
    // The command may need a script or setting from these. A fix made only here can't be proven.
    /(^|\/)(package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|(vitest|jest|playwright)\.config\.\w+)$/.test(path)
  );
}

/** The test didn't get as far as the bug: its own files or something it imports is missing. */
const NOT_THE_BUG =
  /Cannot find (?:module|package)|ERR_MODULE_NOT_FOUND|Failed to (?:load url|resolve import)|does not provide an export named|No test files found|No tests found|no tests ran|Could not find '|ModuleNotFoundError|ImportError|Missing script:/i;

const quote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

/**
 * The two versions of the code: the working tree holds the fix, and `toOld()` takes it away but
 * keeps the test and package files. `restore()` brings the fix back and removes untracked files.
 * Null when nothing changed.
 */
export async function versions(o: { cwd: string; secrets: string[]; testFiles: string[] }) {
  const git = async (args: string) => {
    const r = await sh(`git ${args}`, { cwd: o.cwd, secrets: o.secrets });
    if (r.code !== 0) throw new Error(`git ${args.split(' ')[0]} failed: ${r.output.slice(0, 500)}`);
    return r.output;
  };
  await git('add -A');
  const fields = (await git('diff --cached --name-status --no-renames -z HEAD')).split('\0').filter(Boolean);
  const changed: Array<{ added: boolean; path: string }> = [];
  for (let i = 0; i + 1 < fields.length; i += 2) changed.push({ added: fields[i] === 'A', path: fields[i + 1] });
  if (!changed.length) return null;

  const fix = changed.filter((c) => !o.testFiles.includes(c.path) && !isTestFile(c.path));
  const tree = (await git('write-tree')).trim();
  return {
    changed,
    fix,
    // Everything worth keeping is in the tree, so what is untracked afterwards came from a run.
    restore: () => git(`read-tree --reset -u ${tree} && git clean -fdq`),
    toOld: async () => {
      const existed = fix.filter((c) => !c.added).map((c) => quote(c.path));
      const added = fix.filter((c) => c.added).map((c) => quote(c.path));
      if (existed.length) await git(`checkout -q HEAD -- ${existed.join(' ')}`);
      if (added.length) await git(`rm -q -f -- ${added.join(' ')}`);
    },
  };
}

/**
 * Runs the agent's regression test on the fix, on the old code, and on the fix again (so a flaky
 * test doesn't pass as proof). Leaves the working tree as it found it, minus files the test
 * created. Returns null when the agent changed nothing.
 */
export async function prove(o: { cwd: string; summary: string; secrets: string[]; timeoutMs?: number }): Promise<Proof | null> {
  const test = parseTest(o.summary);
  const code = await versions({ cwd: o.cwd, secrets: o.secrets, testFiles: test?.files ?? [] });
  if (!code) return null;
  const { changed, fix, restore } = code;

  const proof: Proof = { ok: false, reason: '', command: test?.command ?? '', files: test?.files ?? [], fixedOutput: '', oldOutput: '' };
  const no = (reason: string): Proof => ({ ...proof, reason });
  if (!test) return no('the summary has no "## Regression test" section with a command and files.');

  const paths = new Set(changed.map((c) => c.path));
  const missing = test.files.filter((f) => !paths.has(f));
  if (missing.length) return no(`these test files aren't part of the change: ${missing.join(', ')}.`);
  if (!fix.length) return no('the change has only tests and package files, so there is no fix to take away.');

  const run = () => sh(test.command, { cwd: o.cwd, secrets: o.secrets, timeoutMs: o.timeoutMs ?? TIMEOUT_MS });

  try {
    const fixed = await run();
    proof.fixedOutput = fixed.output;
    if (fixed.timedOut) return no('the test took too long with the fix.');
    if (fixed.code !== 0) return no('the test fails with the fix.');
    await restore();

    await code.toOld();
    const old = await run();
    proof.oldOutput = old.output;
    if (old.timedOut) return no('the test took too long on the old code.');
    if (old.code === 0) return no("the test also passes on the old code, so it doesn't catch the bug.");
    if (old.code === 126 || old.code === 127 || NOT_THE_BUG.test(old.output)) {
      return no('on the old code the test fails because something is missing, not because of the bug. Test through code that already exists in the old version.');
    }
    await restore();

    const again = await run();
    if (again.code !== 0) {
      proof.fixedOutput = again.output;
      return no('the test passed once with the fix and then failed, so its result is not reliable.');
    }
    return { ...proof, ok: true };
  } finally {
    await restore();
  }
}

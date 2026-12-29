import { spawn } from 'node:child_process';

export interface ExecResult {
  code: number;
  output: string;
  /** Stopped because it ran too long. */
  timedOut: boolean;
}

/** Replace every secret occurrence so tokens never reach events or logs. */
export function redact(text: string, secrets: string[]): string {
  return secrets.filter((s) => s.length >= 8).reduce((t, s) => t.split(s).join('***'), text);
}

/**
 * Runs a shell command, capturing combined stdout+stderr. Never throws on a non-zero
 * exit code; rejects only if the process can't start. Output is redacted.
 */
export function sh(
  command: string,
  opts: { cwd: string; env?: NodeJS.ProcessEnv; timeoutMs?: number; secrets?: string[] },
): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    const child = spawn('bash', ['-lc', command], {
      cwd: opts.cwd,
      env: childEnv(opts.env),
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true, // its own process group, so a timeout also stops what the command started
    });
    let output = '';
    const onData = (d: Buffer) => {
      output += d.toString();
      if (output.length > 2_000_000) output = output.slice(-1_000_000);
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        process.kill(-child.pid!, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    }, opts.timeoutMs ?? 15 * 60_000);
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, output: redact(output, opts.secrets ?? []), timedOut });
    });
  });
}

/**
 * Environment for repo commands (install, verify, git). The worker's own settings must not
 * leak into the project's toolchain: NODE_ENV=production makes `npm ci` skip devDependencies
 * and Next.js warn about a non-standard NODE_ENV; credentials are removed (see below).
 */
export function childEnv(extra?: NodeJS.ProcessEnv, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, GIT_TERMINAL_PROMPT: '0', CI: '1', ...extra };
  delete env.NODE_ENV;
  delete env.PLAYWRIGHT_BROWSERS_PATH; // the worker's own browser, not the project's
  // The repo's scripts and every dependency's install script run here. They must not inherit
  // the runtime role's AWS credentials (which can read Poof's secrets) or any other token.
  for (const k of Object.keys(env)) if (isCredentialVar(k)) delete env[k];
  return env;
}

/** Env vars that carry or locate credentials: AWS keys / container credential endpoints, tokens. */
export function isCredentialVar(name: string): boolean {
  return (
    (name.startsWith('AWS_') && name !== 'AWS_REGION' && name !== 'AWS_DEFAULT_REGION') ||
    name.startsWith('ECS_CONTAINER_METADATA') ||
    /^(CLAUDE_CODE_OAUTH_TOKEN|ANTHROPIC_API_KEY|GITHUB_TOKEN|GH_TOKEN|NPM_TOKEN)$/.test(name)
  );
}

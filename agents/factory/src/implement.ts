import { query, type SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { clip, event, type RunEvent, type WorkerInvocation } from '@poof/events';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { sh } from './exec.js';
import { openPullRequest } from './github.js';
import { getClaudeToken } from './secrets.js';
import { detectVerifyCommand, installCommand } from './verify.js';

const MAX_FIX_ATTEMPTS = 2;

const SYSTEM_APPEND = `
You are running headless inside Poof's software factory, in an isolated, disposable workspace.
The repository is already cloned and on a fresh branch. Implement the owner's request in this repo.
- Keep the change focused on the request; follow the repo's existing style and conventions.
- Do NOT commit, push, create branches or open pull requests. Poof does that after you finish.
- Run the project's checks (lint / typecheck / tests) yourself when they exist, and fix what you broke.
- There is no human to answer questions mid-run: make reasonable assumptions and state them.
- Finish with a short summary in Markdown, starting with a one-line title, then bullet points of what
  changed and any assumptions. It becomes the pull-request description.`;

/** One-line, human-readable summary of a tool call. */
export function summarizeToolUse(name: string, input: Record<string, unknown>): string {
  const pick = (k: string) => (typeof input[k] === 'string' ? (input[k] as string) : undefined);
  const s = pick('file_path') ?? pick('command') ?? pick('pattern') ?? pick('path') ?? pick('description') ?? '';
  return clip(s.replace(/\s+/g, ' ').trim(), 200);
}

/**
 * One-line description of how Claude Code authenticated, for the run log. Never includes the
 * account email or organization. `subscription` is true only for a claude.ai subscription login
 * on the first-party API with no API key in use.
 */
export function describeAuth(
  apiKeySource: string,
  account: { subscriptionType?: string; tokenSource?: string; apiProvider?: string },
): { subscription: boolean; detail: string } {
  const provider = account.apiProvider ?? 'firstParty';
  const subscription = apiKeySource === 'none' && provider === 'firstParty' && !!account.subscriptionType;
  const parts = [
    subscription ? `Claude subscription (${account.subscriptionType})` : 'NOT a Claude subscription',
    `token: ${account.tokenSource ?? 'unknown'}`,
    `api key: ${apiKeySource}`,
    `provider: ${provider}`,
  ];
  return { subscription, detail: parts.join(' · ') };
}

/** Maps Agent SDK messages to run events (assistant text and tool calls). */
export function eventsFromMessage(m: SDKMessage): RunEvent[] {
  if (m.type !== 'assistant' || m.parent_tool_use_id) return [];
  const out: RunEvent[] = [];
  for (const block of m.message.content as Array<{ type: string; text?: string; name?: string; input?: unknown }>) {
    if (block.type === 'text' && block.text?.trim()) out.push(event({ type: 'message', text: clip(block.text) }));
    if (block.type === 'tool_use' && block.name) {
      out.push(event({ type: 'action', tool: block.name, summary: summarizeToolUse(block.name, (block.input ?? {}) as Record<string, unknown>) }));
    }
  }
  return out;
}

interface AgentOutcome {
  summary: string;
  sessionId?: string;
  costUsd: number;
  ok: boolean;
}

async function* runAgent(
  prompt: string,
  cwd: string,
  claudeToken: string,
  resume: string | undefined,
  result: AgentOutcome,
): AsyncGenerator<RunEvent> {
  const q = query({
    prompt,
    options: {
      cwd,
      resume,
      systemPrompt: { type: 'preset', preset: 'claude_code', append: SYSTEM_APPEND },
      // Isolated microVM, disposable workspace: pre-approve the coding tools and deny anything
      // else instead of prompting (no human is attached during the run, §4.1).
      permissionMode: 'dontAsk',
      allowedTools: ['Read', 'Write', 'Edit', 'MultiEdit', 'Glob', 'Grep', 'Bash', 'TodoWrite', 'NotebookEdit'],
      disallowedTools: ['WebSearch', 'WebFetch', 'Bash(git push:*)', 'Bash(git remote:*)', 'Bash(gh:*)'],
      // The owner's repo: load its CLAUDE.md, but not user-level settings.
      settingSources: ['project'],
      maxTurns: 80,
      // The subscription token is the only credential the agent process sees (no GitHub token).
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        LANG: 'C.UTF-8',
        CI: '1',
        CLAUDE_CODE_OAUTH_TOKEN: claudeToken,
        ANTHROPIC_API_KEY: undefined,
        CLAUDE_AGENT_SDK_CLIENT_APP: 'poof-factory/0.1',
      },
    },
  });
  let authReported = false;
  for await (const m of q) {
    if (m.type === 'system' && m.subtype === 'init' && !authReported && !resume) {
      authReported = true;
      const account = await q.accountInfo().catch(() => ({}));
      const auth = describeAuth(m.apiKeySource, account);
      yield event({ type: 'status', step: 'auth', detail: auth.detail });
      if (!auth.subscription) yield event({ type: 'error', message: `Claude Code is not using the subscription: ${auth.detail}` });
    }
    yield* eventsFromMessage(m);
    if (m.type === 'result') {
      result.sessionId = m.session_id;
      result.costUsd += m.total_cost_usd ?? 0;
      result.ok = m.subtype === 'success';
      if (m.subtype === 'success') result.summary = m.result;
    }
  }
}

function prTitle(summary: string, prompt: string): string {
  const fromSummary = summary
    .split('\n')
    .map((l) => l.replace(/^#+\s*/, '').trim())
    .find(Boolean);
  const base = fromSummary || prompt.split('\n')[0];
  return base.length > 72 ? `${base.slice(0, 69)}…` : base;
}

/**
 * The `implement` phase (§4.1, §4.2): clone → install → Claude Code → verify (≤2 fix loops)
 * → commit → push → open PR. Yields events as it goes and always ends with `phase_result`.
 */
export async function* implement(inv: WorkerInvocation): AsyncGenerator<RunEvent> {
  const started = Date.now();
  const token = inv.repo.token;
  const secrets = [token];
  const root = process.env.WORKSPACE_DIR ?? '/tmp/poof-work';
  const cwd = join(root, inv.runId);
  const authUrl = `https://x-access-token:${token}@github.com/${inv.repo.fullName}.git`;
  const fail = (summary: string) =>
    event({ type: 'phase_result', outcome: 'failed', summary, durationMs: Date.now() - started });

  try {
    yield event({ type: 'status', step: 'credentials' });
    const claudeToken = await getClaudeToken();
    secrets.push(claudeToken);

    yield event({ type: 'status', step: 'cloning', detail: `${inv.repo.fullName}@${inv.repo.baseBranch}` });
    await rm(cwd, { recursive: true, force: true });
    await mkdir(root, { recursive: true });
    const clone = await sh(
      `git clone --depth 50 --branch ${JSON.stringify(inv.repo.baseBranch)} ${JSON.stringify(authUrl)} ${JSON.stringify(cwd)}`,
      { cwd: root, secrets },
    );
    if (clone.code !== 0) return yield fail(`git clone failed:\n${clip(clone.output, 2000)}`);
    // Drop the token from .git/config so the agent can't read it.
    await sh(
      `git remote set-url origin https://github.com/${inv.repo.fullName}.git && git checkout -b ${JSON.stringify(inv.branch)} && git config user.name ${JSON.stringify(inv.author.name)} && git config user.email ${JSON.stringify(inv.author.email)}`,
      { cwd, secrets },
    );

    const pkgPath = join(cwd, 'package.json');
    const pkg = existsSync(pkgPath) ? readFileSync(pkgPath, 'utf8') : null;
    const verify = inv.verify ?? detectVerifyCommand(pkg);
    if (pkg) {
      const cmd = installCommand({
        packageLock: existsSync(join(cwd, 'package-lock.json')),
        pnpmLock: existsSync(join(cwd, 'pnpm-lock.yaml')),
        yarnLock: existsSync(join(cwd, 'yarn.lock')),
      });
      yield event({ type: 'status', step: 'installing', detail: cmd });
      const install = await sh(cmd, { cwd, secrets, timeoutMs: 10 * 60_000 });
      if (install.code !== 0) yield event({ type: 'error', message: `install failed (continuing):\n${clip(install.output, 2000)}` });
    }

    yield event({ type: 'status', step: 'implementing' });
    const agent: AgentOutcome = { summary: '', costUsd: 0, ok: false };
    const contextNote = inv.context ? `\n\nContext from Poof:\n\`\`\`json\n${JSON.stringify(inv.context, null, 2)}\n\`\`\`` : '';
    yield* runAgent(`${inv.prompt}${contextNote}`, cwd, claudeToken, undefined, agent);
    if (!agent.ok) return yield fail(`The agent did not finish successfully.${agent.summary ? `\n${agent.summary}` : ''}`);

    let verifyOk: boolean | undefined;
    if (verify) {
      for (let attempt = 1; ; attempt++) {
        yield event({ type: 'status', step: 'verifying', detail: verify });
        const v = await sh(verify, { cwd, secrets, timeoutMs: 10 * 60_000 });
        verifyOk = v.code === 0;
        yield event({ type: 'verify', command: verify, ok: verifyOk, output: clip(v.output), attempt });
        if (verifyOk || attempt > MAX_FIX_ATTEMPTS) break;
        yield event({ type: 'status', step: 'fixing', detail: `attempt ${attempt} of ${MAX_FIX_ATTEMPTS}` });
        yield* runAgent(
          `The project's checks failed after your change. Fix the failures, then finish with an updated summary.\n\nCommand: ${verify}\n\nOutput:\n\`\`\`\n${clip(v.output, 6000)}\n\`\`\``,
          cwd,
          claudeToken,
          agent.sessionId,
          agent,
        );
      }
    }

    const status = await sh('git add -A && git status --porcelain', { cwd, secrets });
    const files = status.output
      .split('\n')
      .map((l) => l.slice(3).trim())
      .filter(Boolean);
    if (files.length === 0) {
      return yield event({
        type: 'phase_result',
        outcome: 'no_changes',
        summary: agent.summary || 'The agent made no changes.',
        costUsd: agent.costUsd,
        durationMs: Date.now() - started,
      });
    }

    yield event({ type: 'status', step: 'pushing', detail: inv.branch });
    const title = prTitle(agent.summary, inv.prompt);
    const message = `${title}\n\nPoof run ${inv.runId}`;
    const commit = await sh(`git commit -q -F - <<'POOF_MSG'\n${message}\nPOOF_MSG\ngit rev-parse HEAD`, { cwd, secrets });
    if (commit.code !== 0) return yield fail(`git commit failed:\n${clip(commit.output, 2000)}`);
    const commitSha = commit.output.trim().split('\n').pop();
    const push = await sh(`git push ${JSON.stringify(authUrl)} HEAD:refs/heads/${inv.branch}`, { cwd, secrets });
    if (push.code !== 0) return yield fail(`git push failed:\n${clip(push.output, 2000)}`);

    const verifyLine =
      verifyOk === undefined ? '_No checks configured._' : verifyOk ? `✅ \`${verify}\` passed` : `❌ \`${verify}\` failed, see the run log`;
    const body = `${agent.summary}\n\n---\n**Request**\n> ${inv.prompt.split('\n').join('\n> ')}\n\n**Checks:** ${verifyLine}\n\n<sub>Opened by Poof run \`${inv.runId}\`.</sub>`;
    const pr = await openPullRequest({ token, fullName: inv.repo.fullName, head: inv.branch, base: inv.repo.baseBranch, title, body });

    yield event({
      type: 'phase_result',
      outcome: 'pr_opened',
      summary: agent.summary,
      pr,
      commitSha,
      filesChanged: files,
      verifyOk,
      costUsd: agent.costUsd,
      durationMs: Date.now() - started,
    });
  } catch (e) {
    yield fail(`Worker error: ${(e as Error).message}`.split(token).join('***'));
  } finally {
    await rm(cwd, { recursive: true, force: true }).catch(() => undefined);
  }
}

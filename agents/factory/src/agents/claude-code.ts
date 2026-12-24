import { query, type SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { clip, event, type RunEvent } from '@poof/events';
import type { AgentRunOptions, CodingAgent } from './types.js';

/** Deny rules no project policy can lift: the agent never pushes, rewires remotes or browses. */
export const BASE_DISALLOWED = ['WebSearch', 'WebFetch', 'Bash(git push:*)', 'Bash(git remote:*)', 'Bash(gh:*)'];
const CODING_TOOLS = ['Read', 'Write', 'Edit', 'MultiEdit', 'Glob', 'Grep', 'Bash', 'TodoWrite', 'NotebookEdit'];
const DEFAULT_MAX_TURNS = 80;

/** One-line, human-readable summary of a tool call. */
export function summarizeToolUse(name: string, input: Record<string, unknown>): string {
  const pick = (k: string) => (typeof input[k] === 'string' ? (input[k] as string) : undefined);
  const s = pick('file_path') ?? pick('command') ?? pick('pattern') ?? pick('path') ?? pick('description') ?? '';
  return clip(s.replace(/\s+/g, ' ').trim(), 200);
}

/**
 * How Claude Code authenticated, for the run log. Never includes the account email or
 * organization. `subscription` is true only for a claude.ai subscription login on the
 * first-party API with no API key in use.
 */
export function describeAuth(
  apiKeySource: string,
  account: { subscriptionType?: string; tokenSource?: string; apiProvider?: string },
): { subscription: boolean; plan?: string; detail: string } {
  const provider = account.apiProvider ?? 'firstParty';
  // A subscription OAuth token on the first-party API with no API key. Tokens from
  // `claude setup-token` don't report a plan name, so the token source counts too.
  const oauthToken =
    !!account.subscriptionType || account.tokenSource === 'CLAUDE_CODE_OAUTH_TOKEN' || /oauth|claude\.ai/i.test(account.tokenSource ?? '');
  const subscription = apiKeySource === 'none' && provider === 'firstParty' && oauthToken;
  const parts = [
    subscription ? `Claude subscription (${account.subscriptionType ?? 'plan not reported'})` : 'NOT a Claude subscription',
    `token: ${account.tokenSource ?? 'unknown'}`,
    `api key: ${apiKeySource}`,
    `provider: ${provider}`,
  ];
  return { subscription, plan: account.subscriptionType, detail: parts.join(' · ') };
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

/** Claude Code via the Agent SDK, authenticated with the owner's subscription token. */
export const claudeCode: CodingAgent = {
  kind: 'claude-code',

  async *run(opts: AgentRunOptions): AsyncGenerator<RunEvent> {
    const { outcome } = opts;
    const q = query({
      prompt: opts.prompt,
      options: {
        cwd: opts.cwd,
        resume: opts.resume,
        systemPrompt: { type: 'preset', preset: 'claude_code', append: opts.instructions },
        // Isolated microVM, disposable workspace: pre-approve the coding tools and deny anything
        // else instead of prompting (no human is attached during the run, §4.1).
        permissionMode: 'dontAsk',
        allowedTools: opts.probe ? [] : CODING_TOOLS,
        disallowedTools: [...BASE_DISALLOWED, ...(opts.limits.disallowedTools ?? [])],
        // The owner's repo: load its CLAUDE.md, but not user-level settings.
        settingSources: opts.probe ? [] : ['project'],
        maxTurns: opts.probe ? 1 : (opts.limits.maxTurns ?? DEFAULT_MAX_TURNS),
        maxBudgetUsd: opts.limits.maxBudgetUsd,
        // The subscription token is the only credential the agent process sees (no GitHub token).
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          LANG: 'C.UTF-8',
          CI: '1',
          CLAUDE_CODE_OAUTH_TOKEN: opts.credential,
          ANTHROPIC_API_KEY: undefined,
          CLAUDE_AGENT_SDK_CLIENT_APP: 'poof-factory/0.1',
        },
      },
    });
    let authReported = false;
    for await (const m of q) {
      if (m.type === 'system' && m.subtype === 'init' && !authReported && !opts.resume) {
        authReported = true;
        const account = await q.accountInfo().catch(() => ({}));
        const auth = describeAuth(m.apiKeySource, account);
        yield event({ type: 'auth', agent: 'claude-code', subscription: auth.subscription, plan: auth.plan, detail: auth.detail });
      }
      yield* eventsFromMessage(m);
      if (m.type === 'result') {
        outcome.sessionId = m.session_id;
        outcome.costUsd += m.total_cost_usd ?? 0;
        outcome.ok = m.subtype === 'success';
        if (m.subtype === 'success') outcome.summary = m.result;
        else if (m.subtype === 'error_max_budget_usd') outcome.summary = `Stopped: the run reached this project's cost cap ($${opts.limits.maxBudgetUsd}).`;
        else if (m.subtype === 'error_max_turns') outcome.summary = `Stopped: the run reached this project's turn limit (${opts.limits.maxTurns ?? DEFAULT_MAX_TURNS}).`;
      }
    }
  },
};

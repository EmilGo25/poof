import type { AgentKind, RunEvent } from '@poof/events';

/** What a finished agent turn reports back. Filled in by the agent as it runs. */
export interface AgentOutcome {
  ok: boolean;
  summary: string;
  /** Opaque id to continue the same conversation (fix rounds). */
  sessionId?: string;
  /** Cost of this turn at API prices (subscriptions are not billed per call). */
  costUsd: number;
}

export interface AgentRunOptions {
  prompt: string;
  /** Repository checkout, or an empty scratch folder for connection checks. */
  cwd: string;
  /** The connection's credential, read from Secrets Manager. Never logged. */
  credential: string;
  /** Instructions appended to the agent's own system prompt. */
  instructions: string;
  /** Continue an earlier session (from AgentOutcome.sessionId). */
  resume?: string;
  limits: { maxBudgetUsd?: number; maxTurns?: number; disallowedTools?: string[] };
  /** Connection checks: one short turn, no tools. */
  probe?: boolean;
  /** Written as the agent runs. */
  outcome: AgentOutcome;
}

/**
 * A coding agent the factory can drive (Claude Code today). Implementations stream RunEvents
 * (`auth` first, then messages and actions) and fill in `outcome`. They must never put the
 * credential in an event, and must keep the repo's push/remote access out of the agent's reach.
 */
export interface CodingAgent {
  readonly kind: AgentKind;
  run(opts: AgentRunOptions): AsyncGenerator<RunEvent>;
}

export const newOutcome = (): AgentOutcome => ({ ok: false, summary: '', costUsd: 0 });

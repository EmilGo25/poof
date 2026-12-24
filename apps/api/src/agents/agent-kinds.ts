import type { AgentKind } from '@poof/events';

export interface AuthKindInfo {
  kind: string;
  label: string;
  /** Shown next to the credential field. */
  howTo: string;
  placeholder: string;
  /** Loose format check, to catch pasting the wrong thing. */
  pattern: RegExp;
  /** True when usage is billed to a subscription rather than per call. */
  subscription: boolean;
}

export interface AgentKindInfo {
  kind: AgentKind;
  label: string;
  authKinds: AuthKindInfo[];
}

/**
 * Agents Poof can drive, and how each authenticates. Mirrors the worker's registry
 * (agents/factory/src/agents). Adding an agent = an entry here + a CodingAgent there.
 */
export const AGENT_KINDS: AgentKindInfo[] = [
  {
    kind: 'claude-code',
    label: 'Claude Code',
    authKinds: [
      {
        kind: 'subscription_token',
        label: 'Claude subscription',
        howTo: 'In a terminal, run `claude setup-token`, sign in with your Claude account and paste the token it prints.',
        placeholder: 'sk-ant-oat01-…',
        pattern: /^sk-ant-[\w-]{20,}$/,
        subscription: true,
      },
    ],
  },
];

export function findAuthKind(agent: string, authKind: string): { agent: AgentKindInfo; auth: AuthKindInfo } | null {
  const a = AGENT_KINDS.find((k) => k.kind === agent);
  const auth = a?.authKinds.find((k) => k.kind === authKind);
  return a && auth ? { agent: a, auth } : null;
}

/** JSON-safe view for the shell (RegExp dropped). */
export const agentKindsView = () =>
  AGENT_KINDS.map((a) => ({
    kind: a.kind,
    label: a.label,
    authKinds: a.authKinds.map(({ pattern: _p, ...rest }) => rest),
  }));

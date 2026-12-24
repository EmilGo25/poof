import type { AgentKind } from '@poof/events';
import { claudeCode } from './claude-code.js';
import type { CodingAgent } from './types.js';

/** The agents this worker can drive. Adding one = implement CodingAgent and register it here. */
const registry: Record<AgentKind, CodingAgent> = {
  'claude-code': claudeCode,
};

export function getAgent(kind: AgentKind): CodingAgent {
  const agent = registry[kind];
  if (!agent) throw new Error(`Unknown coding agent: ${kind}`);
  return agent;
}

export * from './types.js';

import { z } from 'zod';

/**
 * Contract between the Poof API and the factory worker (docs/SYSTEM_DESIGN.md §4.2).
 * The API POSTs a `WorkerInvocation` to the worker's /invocations endpoint, and the
 * worker answers with a Server-Sent-Events stream of `RunEvent`s.
 */

/** Coding agents the worker can drive. Add a kind here and an implementation in agents/factory. */
export const agentKinds = ['claude-code'] as const;
export type AgentKind = (typeof agentKinds)[number];

/**
 * Which agent to run, with which stored credential, under which limits. The credential itself
 * never travels in the payload: only the Secrets Manager id, readable by the runtime role alone.
 */
export const agentSpecSchema = z.object({
  kind: z.enum(agentKinds),
  /** Secrets Manager id of the connection's credential (poof/<stage>/…). */
  secretId: z.string().regex(/^poof\/[\w-]+\/[\w/-]+$/),
  /** Per-project caps (§4 per-project policy). */
  maxBudgetUsd: z.number().positive().max(1000).optional(),
  maxTurns: z.number().int().positive().max(500).optional(),
  /** Extra tool rules to deny, e.g. `Bash(psql:*)`; added to the worker's fixed deny list. */
  disallowedTools: z.array(z.string().min(1).max(200)).max(50).optional(),
});
export type AgentSpec = z.infer<typeof agentSpecSchema>;

const implementInvocationSchema = z.object({
  runId: z.string().uuid(),
  phase: z.literal('implement'),
  agent: agentSpecSchema,
  prompt: z.string().min(1).max(20_000),
  repo: z.object({
    fullName: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
    baseBranch: z.string().min(1),
    /** Short-lived GitHub App installation token scoped to this one repository. */
    token: z.string().min(1),
  }),
  branch: z.string().regex(/^poof\/[\w.-]+$/),
  /** From poof.yaml `factory.verify`; when absent the worker detects lint/typecheck/test scripts. */
  verify: z.string().optional(),
  /**
   * Fixes of production errors (D40): the change must come with a test that fails on the old
   * code and passes on the new. Without that proof, or with failing checks, no PR is opened.
   */
  requireProof: z.boolean().optional(),
  /** Context the widget/shell attached (page URL, selected element …); free-form for now. */
  context: z.record(z.string(), z.unknown()).optional(),
  author: z.object({ name: z.string(), email: z.string() }),
});

/** Connection test: one minimal agent turn with no repository, to prove the credential works. */
const checkInvocationSchema = z.object({
  runId: z.string().uuid(),
  phase: z.literal('check'),
  agent: agentSpecSchema,
});

export const workerInvocationSchema = z.discriminatedUnion('phase', [implementInvocationSchema, checkInvocationSchema]);
export type WorkerInvocation = z.infer<typeof workerInvocationSchema>;
export type ImplementInvocation = z.infer<typeof implementInvocationSchema>;
export type CheckInvocation = z.infer<typeof checkInvocationSchema>;

/** Two clips fit in the worker's response stream with room to spare. */
export const MAX_CLIP_BYTES = 3_000_000;

const base = { ts: z.string() };

export const runEventSchema = z.discriminatedUnion('type', [
  /** Coarse progress: cloning, installing, implementing, verifying, pushing … */
  z.object({ ...base, type: z.literal('status'), step: z.string(), detail: z.string().optional() }),
  /** Text the agent wrote. */
  z.object({ ...base, type: z.literal('message'), text: z.string() }),
  /** A tool call the agent made (input summarized). */
  z.object({ ...base, type: z.literal('action'), tool: z.string(), summary: z.string() }),
  /** Output of the verify command. */
  z.object({
    ...base,
    type: z.literal('verify'),
    command: z.string(),
    ok: z.boolean(),
    output: z.string(),
    attempt: z.number().int(),
  }),
  /** The regression test, run on the fix and on the old code (D40). */
  z.object({
    ...base,
    type: z.literal('proof'),
    ok: z.boolean(),
    /** Why the test proves nothing; empty when ok. */
    reason: z.string(),
    command: z.string(),
    files: z.array(z.string()),
    /** Test output with the fix, and on the old code; empty when it wasn't run. */
    fixedOutput: z.string(),
    oldOutput: z.string(),
    attempt: z.number().int(),
  }),
  /**
   * A recording of the error being replayed in a browser, on the old code and on the fix (D42).
   * The API stores `data` on its own and drops it from the event.
   */
  z.object({
    ...base,
    type: z.literal('clip'),
    version: z.enum(['old', 'fixed']),
    mime: z.enum(['video/webm', 'image/jpeg']),
    /** Base64; at most MAX_CLIP_BYTES before encoding. */
    data: z.string(),
    /** What went wrong on screen, e.g. "POST /api/cart → 500". Empty when nothing did. */
    problems: z.array(z.string()),
  }),
  /** Why there is no clip. Never fails the run. */
  z.object({ ...base, type: z.literal('no_clip'), reason: z.string() }),
  /** Terminal event of a phase. */
  z.object({
    ...base,
    type: z.literal('phase_result'),
    outcome: z.enum(['pr_opened', 'no_changes', 'failed', 'check_ok']),
    summary: z.string(),
    pr: z.object({ number: z.number().int(), url: z.string() }).optional(),
    commitSha: z.string().optional(),
    filesChanged: z.array(z.string()).optional(),
    verifyOk: z.boolean().optional(),
    costUsd: z.number().optional(),
    durationMs: z.number().optional(),
  }),
  /**
   * How the agent authenticated, reported once per phase. Never contains the credential, the
   * account email or the organization.
   */
  z.object({
    ...base,
    type: z.literal('auth'),
    agent: z.string(),
    /** True when billed to the owner's subscription (no API key, first-party provider). */
    subscription: z.boolean(),
    plan: z.string().optional(),
    detail: z.string(),
  }),
  z.object({ ...base, type: z.literal('error'), message: z.string() }),
]);
export type RunEvent = z.infer<typeof runEventSchema>;
export type RunEventType = RunEvent['type'];

/** Distributive Omit, so `Omit<RunEvent,'ts'>` keeps the discriminated union intact. */
type DistributiveOmit<T, K extends keyof T> = T extends unknown ? Omit<T, K> : never;
export type RunEventInput = DistributiveOmit<RunEvent, 'ts'>;

export function event(e: RunEventInput): RunEvent {
  return { ...e, ts: new Date().toISOString() } as RunEvent;
}

/** Encode one event as an SSE frame. */
export function toSse(e: RunEvent): string {
  return `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`;
}

/**
 * Incremental SSE parser: feed it text chunks, get back complete events.
 * Ignores comments (keep-alives) and frames that don't validate.
 */
export function createSseParser(): (chunk: string) => RunEvent[] {
  let buffer = '';
  return (chunk) => {
    buffer += chunk.replace(/\r\n/g, '\n');
    const out: RunEvent[] = [];
    let idx: number;
    while ((idx = buffer.indexOf('\n\n')) !== -1) {
      const frame = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      const data = frame
        .split('\n')
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5).trimStart())
        .join('\n');
      if (!data) continue;
      try {
        const parsed = runEventSchema.safeParse(JSON.parse(data));
        if (parsed.success) out.push(parsed.data);
      } catch {
        /* malformed frame */
      }
    }
    return out;
  };
}

/** Clip long strings (tool output, logs) before they go into events. */
export function clip(s: string, max = 4000): string {
  return s.length <= max ? s : `${s.slice(0, max / 2)}\n… [${s.length - max} chars clipped] …\n${s.slice(-max / 2)}`;
}

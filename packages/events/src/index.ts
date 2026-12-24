import { z } from 'zod';

/**
 * Contract between the Poof API and the factory worker (docs/SYSTEM_DESIGN.md §4.2).
 * The API POSTs a `WorkerInvocation` to the worker's /invocations endpoint, and the
 * worker answers with a Server-Sent-Events stream of `RunEvent`s.
 */

export const workerInvocationSchema = z.object({
  runId: z.string().uuid(),
  phase: z.literal('implement'),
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
  /** Context the widget/shell attached (page URL, selected element …); free-form for now. */
  context: z.record(z.string(), z.unknown()).optional(),
  author: z.object({ name: z.string(), email: z.string() }),
});
export type WorkerInvocation = z.infer<typeof workerInvocationSchema>;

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
  /** Terminal event of a phase. */
  z.object({
    ...base,
    type: z.literal('phase_result'),
    outcome: z.enum(['pr_opened', 'no_changes', 'failed']),
    summary: z.string(),
    pr: z.object({ number: z.number().int(), url: z.string() }).optional(),
    commitSha: z.string().optional(),
    filesChanged: z.array(z.string()).optional(),
    verifyOk: z.boolean().optional(),
    costUsd: z.number().optional(),
    durationMs: z.number().optional(),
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

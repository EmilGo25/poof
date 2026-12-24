import { event, type CheckInvocation, type RunEvent } from '@poof/events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getAgent, newOutcome } from './agents/index.js';
import { getCredential } from './secrets.js';

/**
 * The `check` phase: prove a connection's credential works with one short agent turn in an
 * empty folder (no repo, no tools). Emits `auth`, then `phase_result` (check_ok | failed).
 */
export async function* check(inv: CheckInvocation): AsyncGenerator<RunEvent> {
  const started = Date.now();
  const cwd = await mkdtemp(join(tmpdir(), 'poof-check-'));
  try {
    const credential = await getCredential(inv.agent.secretId);
    const outcome = newOutcome();
    let sawAuth = false;
    for await (const e of getAgent(inv.agent.kind).run({
      prompt: 'Reply with exactly: poof ok',
      cwd,
      credential,
      instructions: 'This is a credential check from Poof. Reply with exactly the requested text.',
      limits: { maxTurns: 1 },
      probe: true,
      outcome,
    })) {
      if (e.type === 'auth') sawAuth = true;
      if (e.type === 'auth' || e.type === 'error') yield e;
    }
    const ok = outcome.ok && sawAuth;
    yield event({
      type: 'phase_result',
      outcome: ok ? 'check_ok' : 'failed',
      summary: ok ? outcome.summary.trim().slice(0, 200) : `The agent did not answer: ${outcome.summary || 'no result'}`,
      costUsd: outcome.costUsd,
      durationMs: Date.now() - started,
    });
  } catch (e) {
    yield event({ type: 'phase_result', outcome: 'failed', summary: (e as Error).message, durationMs: Date.now() - started });
  } finally {
    await rm(cwd, { recursive: true, force: true }).catch(() => undefined);
  }
}

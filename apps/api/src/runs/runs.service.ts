import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from '@nestjs/common';
import { createSseParser, event, type RunEvent, type RunEventInput, type WorkerInvocation, MAX_CLIP_BYTES } from '@poof/events';
import type { PoofManifest } from '@poof/manifest';
import { Subject, filter, type Observable } from 'rxjs';
import { ConnectionsService } from '../agents/connections.service.js';
import { GitHubService } from '../github/github.service.js';
import type { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { WORKER_CLIENT, type WorkerClient } from './worker.client.js';

export type RunState =
  | 'queued'
  | 'implementing'
  | 'awaiting_code_approval'
  | 'in_qa'
  | 'merging'
  | 'merged'
  | 'no_changes'
  | 'rejected'
  | 'failed';

const INTERRUPTIBLE: RunState[] = ['queued', 'implementing'];
/** The error of a run that was under way when the API stopped. Fixes with it start again (incidents). */
export const INTERRUPTED = 'Interrupted: the Poof API restarted while this run was active.';
const POLL_MS = 30_000;

export interface StreamItem {
  runId: string;
  seq: number;
  event: RunEvent;
}

const IN_QA = 'This fix is being released to QA; approve or reject it on the page of its error (Fixes)';

/** The squash commit's title: the first line of the agent's summary. */
export const mergeTitle = (run: { summary: string | null; prompt: string }): string =>
  ((run.summary ?? run.prompt).split('\n').map((l) => l.replace(/^#+\s*/, '').trim()).find(Boolean) ?? 'Poof change').slice(0, 72);

/**
 * The run orchestrator (D8): a state machine persisted in Postgres. Phase 1 covers
 * implement → PR → code approval (always on, D12-style) → squash-merge.
 */
@Injectable()
export class RunsService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly log = new Logger(RunsService.name);
  private readonly stream = new Subject<StreamItem>();
  private readonly seqs = new Map<string, number>();
  private readonly aborts = new Map<string, AbortController>();
  private poller?: NodeJS.Timeout;

  constructor(
    private readonly prisma: PrismaService,
    private readonly github: GitHubService,
    private readonly connections: ConnectionsService,
    @Inject(WORKER_CLIENT) private readonly worker: WorkerClient,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    // Runs that were mid-flight when the API stopped can't be resumed in phase 1.
    const stale = await this.prisma.run.updateMany({
      where: { state: { in: INTERRUPTIBLE } },
      data: { state: 'failed', error: INTERRUPTED },
    });
    // The merge may have gone through: back to the gate, where the poll below finds out from GitHub.
    for (const { id } of await this.prisma.run.findMany({ where: { state: 'merging' }, select: { id: true } })) {
      await this.prisma.approval.create({ data: { runId: id, gate: 'code' } });
      await this.transition(id, 'awaiting_code_approval');
    }
    if (stale.count) this.log.warn(`marked ${stale.count} interrupted run(s) as failed`);
    this.poller = setInterval(() => void this.pollPullRequests(), POLL_MS);
  }

  onModuleDestroy(): void {
    clearInterval(this.poller);
    for (const a of this.aborts.values()) a.abort();
  }

  // ---------- queries ----------

  list(projectId?: string) {
    return this.prisma.run.findMany({
      // Publish, release and rollback runs have their own page (src/publish).
      where: { kind: 'change', ...(projectId ? { projectId } : {}) },
      orderBy: { createdAt: 'desc' },
      take: 50,
      include: { project: { select: { slug: true, name: true, icon: true, repoPath: true } } },
    });
  }

  async get(id: string) {
    const run = await this.prisma.run.findUnique({
      where: { id },
      include: {
        project: { select: { slug: true, name: true, icon: true, repoPath: true } },
        approvals: { orderBy: { createdAt: 'asc' } },
        agentConnection: { select: { id: true, label: true, agent: true, plan: true } },
      },
    });
    if (!run) throw new NotFoundException();
    return run;
  }

  async events(runId: string): Promise<StreamItem[]> {
    const rows = await this.prisma.runEvent.findMany({ where: { runId }, orderBy: { seq: 'asc' } });
    return rows.map((r) => ({ runId, seq: r.seq, event: r.payload as unknown as RunEvent }));
  }

  async clip(runId: string, version: string) {
    const clip = await this.prisma.runClip.findUnique({ where: { runId_version: { runId, version } } });
    if (!clip) throw new NotFoundException();
    return clip;
  }

  live(runId: string): Observable<StreamItem> {
    return this.stream.pipe(filter((i) => i.runId === runId));
  }

  // ---------- commands ----------

  async create(input: { projectSlug: string; prompt: string; origin?: string; context?: Record<string, unknown>; incidentId?: string }) {
    const project = await this.prisma.project.findUnique({ where: { slug: input.projectSlug } });
    if (!project) throw new NotFoundException(`No project "${input.projectSlug}"`);
    const { connectionId } = await this.connections.resolveForProject(project.id);
    const run = await this.prisma.run.create({
      data: {
        projectId: project.id,
        agentConnectionId: connectionId,
        origin: input.origin ?? 'shell',
        prompt: input.prompt,
        context: input.context as Prisma.InputJsonValue | undefined,
        branch: 'pending',
        incidentId: input.incidentId,
      },
    });
    const branch = `poof/${run.id.slice(0, 8)}`;
    await this.prisma.run.update({ where: { id: run.id }, data: { branch } });
    void this.execute(run.id).catch((e) => this.log.error({ err: e, runId: run.id, project: project.slug }));
    return { ...run, branch };
  }

  async approve(id: string) {
    const run = await this.get(id);
    if (run.state === 'in_qa') throw new ConflictException(IN_QA);
    if (run.state !== 'awaiting_code_approval' || !run.prNumber) {
      throw new ConflictException(`Run is ${run.state}; only runs awaiting code approval can be approved`);
    }
    await this.decide(id, 'approved');
    await this.transition(id, 'merging');
    await this.emit(id, { type: 'status', step: 'merging', detail: `squash-merging PR #${run.prNumber}` });
    try {
      const sha = await this.github.mergePull(run.project.repoPath, run.prNumber, mergeTitle(run));
      await this.github.deleteBranch(run.project.repoPath, run.branch).catch(() => undefined);
      await this.prisma.run.update({ where: { id }, data: { state: 'merged', mergedSha: sha, mergedAt: new Date() } });
      await this.emit(id, { type: 'status', step: 'merged', detail: sha });
    } catch (e) {
      // Merge failed (conflict, branch protection …): back to the gate so the owner can act.
      this.log.warn({ err: e, runId: id });
      await this.prisma.run.update({ where: { id }, data: { state: 'awaiting_code_approval' } });
      await this.prisma.approval.create({ data: { runId: id, gate: 'code' } });
      await this.emit(id, { type: 'error', message: `Merge failed: ${(e as Error).message}` });
      throw new BadRequestException(`Merge failed: ${(e as Error).message}`);
    }
    return this.get(id);
  }

  async reject(id: string) {
    const run = await this.get(id);
    if (run.state === 'in_qa') throw new ConflictException(IN_QA);
    if (run.state === 'awaiting_code_approval' && run.prNumber) {
      await this.decide(id, 'rejected');
      await this.github.closePull(run.project.repoPath, run.prNumber);
      await this.github.deleteBranch(run.project.repoPath, run.branch).catch(() => undefined);
    } else if (run.state === 'implementing' || run.state === 'queued') {
      this.aborts.get(id)?.abort();
    } else {
      throw new ConflictException(`Run is ${run.state}; nothing to reject or cancel`);
    }
    await this.transition(id, 'rejected');
    await this.emit(id, { type: 'status', step: 'rejected' });
    return this.get(id);
  }

  /** Deletes a run's branch, which also closes its PR. A branch that doesn't exist is fine. */
  dropBranch(repo: string, branch: string): Promise<void> {
    return this.github.deleteBranch(repo, branch);
  }

  // ---------- fixes on their way through QA (D44) ----------
  // While a run is `in_qa`, its `fix` run in src/publish owns the PR; these hand it back.

  /** Shown with the review while a fix has to keep the separate merge and promote approvals. */
  async setHold(run: { id: string; data: Prisma.JsonValue }, reason: string): Promise<void> {
    if ((run.data as { hold?: string } | null)?.hold === reason) return;
    await this.prisma.run.update({ where: { id: run.id }, data: { data: { hold: reason } } });
  }

  /** The fix can't go on by itself: the owner reviews the PR, and its release follows separately. */
  async backToReview(id: string, reason: string): Promise<void> {
    const { count } = await this.prisma.run.updateMany({
      where: { id, state: 'in_qa' },
      data: { state: 'awaiting_code_approval', data: { hold: reason } },
    });
    if (count) await this.emit(id, { type: 'status', step: 'review', detail: reason });
  }

  async settleMerged(id: string, sha: string | null, detail: string): Promise<void> {
    await this.decide(id, 'approved');
    await this.prisma.run.update({ where: { id }, data: { state: 'merged', mergedSha: sha, mergedAt: new Date() } });
    await this.emit(id, { type: 'status', step: 'merged', detail });
  }

  async settleRejected(id: string, detail?: string): Promise<void> {
    await this.decide(id, 'rejected');
    await this.transition(id, 'rejected');
    await this.emit(id, { type: 'status', step: 'rejected', ...(detail ? { detail } : {}) });
  }

  // ---------- internals ----------

  private async execute(runId: string): Promise<void> {
    const run = await this.prisma.run.findUniqueOrThrow({ where: { id: runId }, include: { project: true } });
    const abort = new AbortController();
    this.aborts.set(runId, abort);
    let gotResult = false;
    try {
      await this.transition(runId, 'implementing');
      await this.emit(runId, { type: 'status', step: 'starting', detail: 'requesting a factory worker' });
      const manifest = run.project.manifest as PoofManifest | null;
      const { connectionId, spec } = await this.connections.resolveForProject(run.projectId);
      if (connectionId !== run.agentConnectionId) {
        await this.prisma.run.update({ where: { id: runId }, data: { agentConnectionId: connectionId } });
      }
      const inv: WorkerInvocation = {
        runId,
        phase: 'implement',
        agent: spec,
        prompt: run.prompt,
        repo: {
          fullName: run.project.repoPath,
          baseBranch: run.project.defaultBranch,
          token: await this.github.repoScopedToken(run.project.repoPath),
        },
        branch: run.branch,
        verify: manifest?.factory?.verify,
        requireProof: run.origin === 'incident',
        context: (run.context as Record<string, unknown> | null) ?? undefined,
        author: await this.github.botAuthor(),
      };
      const parse = createSseParser();
      for await (const chunk of this.worker.invoke(inv, abort.signal)) {
        for (const e of parse(chunk)) {
          await this.record(runId, e);
          if (e.type === 'auth') {
            await this.prisma.run.update({ where: { id: runId }, data: { authSubscription: e.subscription } });
            await this.connections.recordUse(connectionId, e).catch(() => undefined);
          }
          if (e.type === 'phase_result') {
            gotResult = true;
            await this.onPhaseResult(runId, e);
          }
        }
      }
      if (!gotResult) throw new Error('the worker stream ended without a result');
    } catch (e) {
      if (abort.signal.aborted) return; // cancelled by reject()
      const message = (e as Error).message;
      this.log.error({ err: e, runId, project: run.project.slug });
      await this.emit(runId, { type: 'error', message });
      await this.prisma.run.update({ where: { id: runId }, data: { state: 'failed', error: message } });
    } finally {
      this.aborts.delete(runId);
    }
  }

  private async onPhaseResult(runId: string, e: Extract<RunEvent, { type: 'phase_result' }>): Promise<void> {
    const common = { summary: e.summary, costUsd: e.costUsd ?? null };
    if (e.outcome === 'pr_opened' && e.pr) {
      await this.prisma.run.update({
        where: { id: runId },
        data: { ...common, state: 'awaiting_code_approval', prNumber: e.pr.number, prUrl: e.pr.url, commitSha: e.commitSha ?? null, checksState: 'pending' },
      });
      await this.prisma.approval.create({ data: { runId, gate: 'code' } });
    } else if (e.outcome === 'no_changes') {
      await this.prisma.run.update({ where: { id: runId }, data: { ...common, state: 'no_changes' } });
    } else {
      // The agent finished but its change didn't work out: worth counting, not an error in Poof.
      this.log.warn({ message: 'the agent run ended without a usable change', runId });
      await this.prisma.run.update({ where: { id: runId }, data: { ...common, state: 'failed', error: e.summary } });
    }
  }

  /** Keeps PR-backed runs in sync with GitHub (no webhooks on localhost, D2′). */
  async pollPullRequests(): Promise<void> {
    const runs = await this.prisma.run.findMany({
      where: { state: { in: ['awaiting_code_approval', 'in_qa'] }, prNumber: { not: null } },
      include: {
        project: { select: { repoPath: true } },
        fixReleases: { orderBy: { createdAt: 'desc' }, take: 1, select: { state: true } },
      },
    });
    for (const run of runs) {
      try {
        const pr = await this.github.getPull(run.project.repoPath, run.prNumber!);
        // A fix run that is still going notices this itself, at its review.
        const owned = run.state === 'in_qa' && run.fixReleases[0]?.state !== 'failed';
        if (pr.merged && !owned) {
          await this.settleMerged(run.id, pr.merge_commit_sha, 'merged on GitHub');
          continue;
        }
        if (pr.state === 'closed' && !owned) {
          await this.settleRejected(run.id, 'PR closed on GitHub');
          continue;
        }
        const checks = await this.github.checksState(run.project.repoPath, pr.head.sha);
        if (checks !== run.checksState) {
          await this.prisma.run.update({ where: { id: run.id }, data: { checksState: checks } });
          await this.emit(run.id, { type: 'status', step: 'checks', detail: checks });
        }
      } catch (e) {
        this.log.warn({ err: e, runId: run.id });
      }
    }
  }

  private async decide(runId: string, status: 'approved' | 'rejected'): Promise<void> {
    await this.prisma.approval.updateMany({
      where: { runId, gate: 'code', status: 'pending' },
      data: { status, decidedAt: new Date() },
    });
  }

  private async transition(runId: string, state: RunState): Promise<void> {
    await this.prisma.run.update({ where: { id: runId }, data: { state } });
  }

  /** Appends an event to a run's log and live stream (also used by Publish runs). */
  emit(runId: string, e: RunEventInput): Promise<void> {
    return this.record(runId, event(e));
  }

  private async nextSeq(runId: string): Promise<number> {
    let seq = this.seqs.get(runId);
    if (seq === undefined) {
      const last = await this.prisma.runEvent.findFirst({ where: { runId }, orderBy: { seq: 'desc' } });
      seq = last?.seq ?? 0;
    }
    seq += 1;
    this.seqs.set(runId, seq);
    return seq;
  }

  async record(runId: string, e: RunEvent): Promise<void> {
    if (e.type === 'clip') {
      const clip = { mime: e.mime, data: Buffer.from(e.data, 'base64') };
      if (clip.data.length > MAX_CLIP_BYTES) return;
      const key = { runId, version: e.version };
      await this.prisma.runClip.upsert({ where: { runId_version: key }, create: { ...key, ...clip }, update: clip });
      e = { ...e, data: '' }; // the run page loads it separately
    }
    const seq = await this.nextSeq(runId);
    await this.prisma.runEvent.create({
      data: { runId, seq, type: e.type, payload: e as unknown as Prisma.InputJsonValue, ts: new Date(e.ts) },
    });
    this.stream.next({ runId, seq, event: e });
  }
}

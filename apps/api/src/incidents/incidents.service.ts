import { ConflictException, Inject, Injectable, Logger, NotFoundException, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import type { RunEvent } from '@poof/events';
import { CONFIG, type PoofConfig } from '../config/config.js';
import type { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { currentStage, STAGES, type StageKey } from '../publish/graph.js';
import { INTERRUPTED, RunsService } from '../runs/runs.service.js';
import { findErrors, type LoggedError, type LogLine } from './log-errors.js';
import { PROJECT_LOGS, type ProjectLogEvent, type ProjectLogs } from './log-source.js';
import { FIXABLE, PHASE_ORDER, phaseOf, type FixPipeline, type FixRelease } from './phase.js';
import { fixPrompt } from './prompt.js';

const CURSOR = 'projects';
const MINUTE = 60_000;
/** Lines reach CloudWatch a few seconds after they are written; read only what has settled. */
const SETTLE_MS = Number(process.env.POOF_INCIDENTS_SETTLE_MS ?? MINUTE);
const FIRST_READ_MS = 60 * MINUTE;
const MAX_READ_MS = 24 * 60 * MINUTE;
/** A noisy app, or a visitor making up errors, can't fill the database. */
const MAX_OPEN_PER_PROJECT = 200;
/** Runs that keep the project's one fix slot. */
const ACTIVE_FIX = ['queued', 'implementing', 'awaiting_code_approval', 'in_qa', 'merging'];
/** A fix cut off by an API restart starts again by itself, if that was recent and not twice in a row. */
const RESTART_WITHIN_MS = 60 * MINUTE;

const include = {
  project: { select: { id: true, slug: true, name: true, icon: true, repoPath: true, qaUrl: true } },
  runs: {
    orderBy: { createdAt: 'desc' as const },
    include: {
      // The run that has the fix, or had it last (D44).
      fixReleases: {
        orderBy: { createdAt: 'desc' as const },
        take: 1,
        include: { stages: { orderBy: { position: 'asc' as const } }, approvals: true },
      },
    },
  },
};
type IncidentWithRuns = Prisma.IncidentGetPayload<{ include: typeof include }>;
type Attempt = IncidentWithRuns['runs'][number];
type Found = LoggedError & { source: 'log' | 'health' };

/**
 * Self-healing, first part (D40 §4.7): finds production errors of published projects in their
 * logs, groups them into incidents, and starts a fix run when the owner asks for one. The fix is
 * a change run; src/publish takes its PR to QA for one review, or it keeps the two gates (D44).
 */
@Injectable()
export class IncidentsService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly log = new Logger(IncidentsService.name);
  private timer?: NodeJS.Timeout;
  private scanning = false;
  private lastError: string | null = null;
  private readonly starting = new Set<string>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly runs: RunsService,
    @Inject(PROJECT_LOGS) private readonly logs: ProjectLogs,
    @Inject(CONFIG) private readonly config: PoofConfig,
  ) {}

  onApplicationBootstrap(): void {
    // The log group belongs to the projects platform, like Publish.
    if (!this.config.publishEnabled) return;
    this.timer = setInterval(() => void this.tick(), Number(process.env.POOF_INCIDENTS_TICK_MS ?? MINUTE));
  }

  onModuleDestroy(): void {
    clearInterval(this.timer);
  }

  // ---------- detection ----------

  private async tick(): Promise<void> {
    if (this.scanning) return;
    this.scanning = true;
    try {
      await this.restartInterrupted().catch((e) => this.log.warn({ message: 'restarting an interrupted fix failed', err: e }));
      await this.scan();
      this.lastError = null;
    } catch (e) {
      const message = (e as Error).message;
      // Once per problem, not once a minute. The Fixes page shows it as well.
      if (message !== this.lastError) this.log.error({ message: 'reading project logs failed', err: e });
      this.lastError = message;
    } finally {
      this.scanning = false;
    }
  }

  /** Reads the log lines since the last scan and records the errors in them. */
  async scan(now = Date.now()): Promise<void> {
    const cursor = await this.prisma.logCursor.findUnique({ where: { name: CURSOR } });
    const to = new Date(now - SETTLE_MS);
    const from = new Date(Math.max(cursor?.readTo.getTime() ?? to.getTime() - FIRST_READ_MS, to.getTime() - MAX_READ_MS));
    if (from >= to) return;

    // Only what is live on prod: QA errors belong to its release run, and unpublished apps are gone.
    const live = await this.prisma.release.findMany({
      where: { env: 'prod', status: 'live' },
      orderBy: { createdAt: 'asc' },
      select: { projectId: true, sha: true, runtime: true, project: { select: { slug: true } } },
    });
    const onLambda = live.filter((r) => r.runtime === 'lambda').map((r) => r.project.slug);
    const { events, truncated } = live.length ? await this.logs.read(from, to, onLambda) : { events: [], truncated: false };
    if (truncated) this.log.warn({ message: 'too many project log lines in one read; some were skipped' });

    for (const { projectId, sha, project } of new Map(live.map((r) => [r.projectId, r])).values()) {
      const errors: Found[] = [
        ...findErrors(linesOf(events, `${project.slug}/prod/app`)).map((e) => ({ ...e, source: 'log' as const })),
        ...findErrors(linesOf(events, `${project.slug}/prod/health`)).map((e) => ({ ...e, source: 'health' as const })),
      ];
      await this.record(projectId, sha || null, errors);
    }
    await this.prisma.logCursor.upsert({ where: { name: CURSOR }, create: { name: CURSOR, readTo: to }, update: { readTo: to } });
  }

  private async record(projectId: string, liveSha: string | null, errors: Found[]): Promise<void> {
    const groups = new Map<string, Found[]>();
    for (const e of errors) {
      const key = `${e.errorType}\n${e.fingerprint}`;
      groups.set(key, [...(groups.get(key) ?? []), e]);
    }
    if (!groups.size) return;
    let open = await this.prisma.incident.count({ where: { projectId, status: 'open' } });
    for (const group of groups.values()) {
      const last = group.reduce((a, b) => (b.ts >= a.ts ? b : a));
      const firstSeen = new Date(Math.min(...group.map((e) => e.ts)));
      const lastSeen = new Date(last.ts);
      const id = { projectId, env: 'prod', errorType: last.errorType, fingerprint: last.fingerprint };
      const latest = { message: last.message, excerpt: last.excerpt, lastSeen, liveSha };
      const known = await this.prisma.incident.findUnique({ where: { projectId_env_errorType_fingerprint: id } });
      if (known) {
        const returned = known.status === 'resolved' && lastSeen > (known.resolvedAt ?? known.lastSeen);
        await this.prisma.incident.update({
          where: { id: known.id },
          data: { ...latest, count: { increment: group.length }, ...(returned ? { status: 'open', resolvedAt: null } : {}) },
        });
      } else if (open < MAX_OPEN_PER_PROJECT) {
        open++;
        await this.prisma.incident.create({ data: { ...id, ...latest, source: last.source, count: group.length, firstSeen } });
      }
    }
  }

  // ---------- queries ----------

  async overview() {
    const [cursor, incidents] = await Promise.all([
      this.prisma.logCursor.findUnique({ where: { name: CURSOR } }),
      this.prisma.incident.findMany({ orderBy: { lastSeen: 'desc' }, take: 300, include }),
    ]);
    const releases = await this.releases(incidents);
    return {
      enabled: this.config.publishEnabled,
      readTo: cursor?.readTo ?? null,
      error: this.lastError,
      // The sort is stable: within a phase, the latest error stays first.
      incidents: incidents
        .map((i) => this.view(i, releases))
        .sort((a, b) => PHASE_ORDER.indexOf(a.phase) - PHASE_ORDER.indexOf(b.phase)),
    };
  }

  async get(id: string) {
    const incident = await this.find(id);
    const releases = await this.releases([incident]);
    const runIds = incident.runs.map((r) => r.id);
    const [proofs, clips] = await Promise.all([this.proofs(runIds), this.clips(runIds)]);
    return {
      ...this.view(incident, releases),
      excerpt: incident.excerpt,
      attempts: incident.runs.map((r) => ({
        id: r.id,
        state: r.state,
        prNumber: r.prNumber,
        prUrl: r.prUrl,
        checksState: r.checksState,
        summary: r.summary,
        error: r.error,
        costUsd: r.costUsd,
        createdAt: r.createdAt,
        mergedAt: r.mergedAt,
        proof: proofs.get(r.id) ?? null,
        clips: clips.filter((c) => c.runId === r.id).flatMap(({ e }) => (e.type === 'clip' ? [{ version: e.version, problems: e.problems }] : [])),
        /** Why this fix needs two approvals, while it does. */
        hold: r.state === 'awaiting_code_approval' ? ((r.data as { hold?: string } | null)?.hold ?? null) : null,
        pipeline: pipelineView(r),
        noClip: clips.flatMap(({ runId, e }) => (runId === r.id && e.type === 'no_clip' ? [e.reason] : [])).at(-1) ?? null,
        release: releases.get(r.id) ?? null,
      })),
    };
  }

  // ---------- commands ----------

  /** "Fix this": starts a factory run on the incident. One fix at a time per project. */
  async fix(id: string) {
    const incident = await this.find(id);
    const { projectId } = incident;
    if (this.starting.has(projectId)) throw new ConflictException('A fix for this project is already starting');
    this.starting.add(projectId);
    try {
      const { phase } = this.view(incident, await this.releases([incident]));
      if (!FIXABLE.includes(phase)) {
        throw new ConflictException(
          phase === 'resolved' || phase === 'ignored' ? `This error is ${phase}; reopen it first` : 'A fix for this error is already under way',
        );
      }
      const other = await this.prisma.run.findFirst({ where: { projectId, incidentId: { not: null }, state: { in: ACTIVE_FIX } } });
      if (other) throw new ConflictException('Another fix for this project is in progress; finish or reject it first');
      await this.runs.create({
        projectSlug: incident.project.slug,
        prompt: fixPrompt(incident),
        origin: 'incident',
        incidentId: id,
        context: {
          error: {
            type: incident.errorType,
            environment: incident.env,
            liveCommit: incident.liveSha,
            times: incident.count,
            firstSeen: incident.firstSeen,
            lastSeen: incident.lastSeen,
          },
          logs: { message: incident.message, latest: incident.excerpt },
          earlierAttempts: incident.runs.slice(0, 3).map((r) => ({ result: r.state, summary: r.summary, error: r.error })),
        },
      });
    } finally {
      this.starting.delete(projectId);
    }
    return this.get(id);
  }

  /**
   * Starts fixes again that an API restart (such as a deploy of Poof) cut off. It's a new attempt on
   * a new branch, because the old worker may still be running. That one's branch is deleted
   * once the new attempt is done, which also closes a PR it may have opened.
   */
  async restartInterrupted(now = Date.now()): Promise<void> {
    const cut = await this.prisma.run.findMany({
      where: { incidentId: { not: null }, state: 'failed', error: INTERRUPTED, updatedAt: { gt: new Date(now - RESTART_WITHIN_MS) } },
      select: { id: true, incidentId: true },
    });
    for (const { id, incidentId } of cut) {
      const incident = await this.find(incidentId!);
      const [latest, previous] = incident.runs;
      if (incident.status === 'open' && latest.id === id && previous?.error !== INTERRUPTED) {
        await this.fix(incident.id);
      } else if (latest.id !== id && !['queued', 'implementing'].includes(latest.state)) {
        const run = incident.runs.find((r) => r.id === id)!;
        await this.runs.dropBranch(incident.project.repoPath, run.branch);
      }
    }
  }

  async setStatus(id: string, status: 'open' | 'resolved' | 'ignored') {
    const incident = await this.find(id);
    if (status !== 'open' && incident.runs.some((r) => ACTIVE_FIX.includes(r.state))) {
      throw new ConflictException('A fix is in progress; approve, reject or cancel it first');
    }
    await this.prisma.incident.update({ where: { id }, data: { status, resolvedAt: status === 'resolved' ? new Date() : null } });
    return this.get(id);
  }

  // ---------- helpers ----------

  private async find(id: string): Promise<IncidentWithRuns> {
    const incident = await this.prisma.incident.findUnique({ where: { id }, include });
    if (!incident) throw new NotFoundException();
    return incident;
  }

  private view(i: IncidentWithRuns, releases: Map<string, FixRelease>) {
    const latest = i.runs[0] ?? null;
    return {
      id: i.id,
      project: i.project,
      env: i.env,
      source: i.source,
      errorType: i.errorType,
      message: i.message,
      count: i.count,
      firstSeen: i.firstSeen,
      lastSeen: i.lastSeen,
      liveSha: i.liveSha,
      resolvedAt: i.resolvedAt,
      phase: phaseOf(i, latest, latest ? (releases.get(latest.id) ?? null) : null, latest ? pipelineOf(latest) : null),
      attemptCount: i.runs.length,
      costUsd: i.runs.reduce((sum, r) => sum + (r.costUsd ?? 0), 0),
    };
  }

  /** The last regression-test result of each run: what the test did on the old code and on the fix. */
  private async proofs(runIds: string[]): Promise<Map<string, Extract<RunEvent, { type: 'proof' }>>> {
    const rows = await this.prisma.runEvent.findMany({ where: { runId: { in: runIds }, type: 'proof' }, orderBy: { seq: 'asc' } });
    return new Map(rows.map((r) => [r.runId, r.payload as unknown as Extract<RunEvent, { type: 'proof' }>]));
  }

  /** Which recordings each run has, or why it has none (D42). */
  private async clips(runIds: string[]): Promise<Array<{ runId: string; e: RunEvent }>> {
    const rows = await this.prisma.runEvent.findMany({ where: { runId: { in: runIds }, type: { in: ['clip', 'no_clip'] } }, orderBy: { seq: 'asc' } });
    return rows.map((r) => ({ runId: r.runId, e: r.payload as unknown as RunEvent }));
  }

  /** For each merged fix, the release run that carries it: the first to reach prod, else the latest. */
  private async releases(incidents: IncidentWithRuns[]): Promise<Map<string, FixRelease>> {
    const fixes = incidents.flatMap((i) => i.runs).filter((r) => r.state === 'merged');
    const out = new Map<string, FixRelease>();
    if (!fixes.length) return out;
    const projectId = { in: [...new Set(fixes.map((r) => r.projectId))] };
    const [runs, prod] = await Promise.all([
      this.prisma.run.findMany({
        where: { projectId, kind: { in: ['release', 'publish', 'fix'] } },
        orderBy: { createdAt: 'asc' },
        select: { id: true, projectId: true, state: true, createdAt: true, data: true },
      }),
      this.prisma.release.findMany({
        where: { projectId, env: 'prod', status: { not: 'failed' }, runId: { not: null } },
        select: { runId: true, createdAt: true },
      }),
    ]);
    const shippedAt = new Map(prod.map((r) => [r.runId!, r.createdAt]));
    for (const fix of fixes) {
      // By commit too: a PR merged on GitHub is noticed late, maybe after its release started.
      const carrying = runs.filter(
        (r) =>
          r.projectId === fix.projectId &&
          ((fix.mergedAt && r.createdAt >= fix.mergedAt) || (r.data as { sha?: string } | null)?.sha === fix.mergedSha),
      );
      const run = carrying.find((r) => shippedAt.has(r.id)) ?? carrying.at(-1);
      if (run) out.set(fix.id, { runId: run.id, state: run.state, shippedAt: shippedAt.get(run.id) ?? null });
    }
    return out;
  }
}

const pipelineOf = (r: Attempt): FixPipeline | null => {
  const run = r.fixReleases[0];
  return run ? { state: run.state, approved: run.approvals.some((a) => a.status === 'approved') } : null;
};

/** The fix's way through QA to prod, for its attempt on the incident page. */
function pipelineView(r: Attempt) {
  const run = r.fixReleases[0];
  if (!run) return null;
  return {
    runId: run.id,
    state: run.state,
    current: currentStage(run.stages)?.key ?? null,
    stages: run.stages.map((s) => ({
      key: s.key,
      label: STAGES[s.key as StageKey]?.label ?? s.key,
      status: s.status,
      detail: s.detail,
      output: s.status === 'failed' ? s.output : null,
    })),
  };
}

const linesOf = (events: ProjectLogEvent[], stream: string): LogLine[] => events.filter((e) => e.stream === stream);

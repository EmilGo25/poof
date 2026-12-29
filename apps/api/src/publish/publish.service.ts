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
import { createSseParser, type WorkerInvocation } from '@poof/events';
import {
  parseDeploySection,
  runtimeOf,
  secretNames,
  type DeployRuntime,
  type DeploySpec,
  type PoofManifest,
} from '@poof/manifest';
import { randomBytes } from 'node:crypto';
import { ConnectionsService } from '../agents/connections.service.js';
import { CONFIG, type PoofConfig } from '../config/config.js';
import { Prisma, type Project, type Run } from '../generated/prisma/client.js';
import { GitHubService } from '../github/github.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { mergeTitle, RunsService } from '../runs/runs.service.js';
import { WORKER_CLIENT, type WorkerClient } from '../runs/worker.client.js';
import { PROJECTS_CLOUD, type ProjectsCloud } from './cloud.js';
import {
  ACTIVE_PUBLISH_STATES,
  currentStage,
  isGate,
  PUBLISH_KINDS,
  runState,
  STAGES,
  stagesFor,
  type RunKind,
  type StageKey,
} from './graph.js';
import { deployedSpec } from './deployed.js';
import { protectedChange, sharedKeys } from './fix-policy.js';
import { describeLogCheck, parseLogCheck, type LogCheck } from './log-check.js';
import { lambdaRelease, type LambdaReleaseState } from './lambda-release.js';
import { PROPOSAL_PROMPT } from './proposal.js';

type Json = Record<string, unknown>;
type StepResult =
  | {
      status: 'passed' | 'skipped';
      detail?: string;
      output?: string;
      data?: Json;
      skip?: StageKey[];
    }
  | {
      status: 'running' | 'waiting';
      detail?: string;
      external?: Json;
      data?: Json;
    }
  | { status: 'failed'; detail: string; output?: string };

/** Ids and results a stage keeps between ticks (RunStage.external). */
interface StageExt {
  buildId?: string;
  commandId?: string;
  started?: boolean;
  outcome?: 'pr_opened' | 'no_changes' | 'failed';
  prNumber?: number;
  summary?: string;
  attempts?: number;
  /** Release of an app on Lambda (D43). */
  lambda?: LambdaReleaseState;
  /** The release itself is done; the address is moving to its runtime. */
  released?: boolean;
  switchBuildId?: string;
  /** Review of a fix: when GitHub was last asked whether the PR or the default branch moved. */
  checkedAt?: number;
}

interface RunData {
  sha?: string;
  specRef?: string;
  spec?: DeploySpec;
  specKey?: string;
  tag?: string;
  mergedSha?: string;
  logCheck?: LogCheck;
  /** Rollback: the runtime the release was built for. Other runs use the spec's. */
  runtime?: DeployRuntime;
  /** The previewed spec takes away QA's access to the shared keys (D44). */
  qaOwnSecrets?: boolean;
  /** Fix (D44): what was built and runs on QA. `sha` is GitHub's test merge of the two commits. */
  headSha?: string;
  baseSha?: string;
  /** Content id of the built commit; the merged commit must have the same one to reach prod. */
  tree?: string;
}

const PUBLISHABLE = /^[a-z0-9][a-z0-9-]{0,39}$/;
/** The detail of a stage ended by an unpublish. */
const CANCELLED = 'cancelled: the app was unpublished';
const OUTPUT_LIMIT = 20_000;
/** While a fix waits for its review, GitHub is asked this often whether something moved. */
const REVIEW_CHECK_MS = 60_000;
const tail = (s: string, n = OUTPUT_LIMIT) =>
  s.length > n ? `…\n${s.slice(-n)}` : s;
const lastLine = (s: string) =>
  s.trim().split('\n').filter(Boolean).pop() ?? '';
/** Stable JSON for comparing specs regardless of key order. */
const stable = (v: unknown): string =>
  JSON.stringify(v, (_k, x) =>
    x && typeof x === 'object' && !Array.isArray(x)
      ? Object.fromEntries(
          Object.entries(x).sort(([a], [b]) => a.localeCompare(b)),
        )
      : x,
  );

/**
 * The Publish orchestrator (D37 §4.6). Runs follow the stage graph in ./graph.ts; every step is
 * a RunStage row, and work running in AWS is recorded by id, so a restarted API resumes where it
 * was. A tick advances active runs: each stage handler either starts its work or checks on it.
 * Waits for the owner (approval, secrets, promote) are just stages in `waiting`.
 */
/** A stage that reported failure (rather than throwing), for the log. */
class PublishStageError extends Error {}

@Injectable()
export class PublishService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly log = new Logger(PublishService.name);
  private readonly busy = new Set<string>();
  private readonly agents = new Map<string, Promise<void>>();
  private timers: NodeJS.Timeout[] = [];
  private watching = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly github: GitHubService,
    private readonly connections: ConnectionsService,
    private readonly runs: RunsService,
    @Inject(WORKER_CLIENT) private readonly worker: WorkerClient,
    @Inject(PROJECTS_CLOUD) private readonly cloud: ProjectsCloud,
    @Inject(CONFIG) private readonly config: PoofConfig,
  ) {}

  onApplicationBootstrap(): void {
    if (!this.config.publishEnabled) return;
    const tick = Number(process.env.POOF_PUBLISH_TICK_MS ?? 5000);
    this.timers.push(setInterval(() => void this.tick(), tick));
    this.timers.push(
      setInterval(
        () => void this.watchMerges(),
        Number(process.env.POOF_PUBLISH_WATCH_MS ?? 60_000),
      ),
    );
  }

  onModuleDestroy(): void {
    this.timers.forEach(clearInterval);
  }

  // ---------- queries ----------

  async overview(slug: string) {
    const project = await this.project(slug);
    const [secrets, releases, runs] = await Promise.all([
      this.prisma.projectSecret.findMany({
        where: { projectId: project.id },
        orderBy: { name: 'asc' },
      }),
      this.prisma.release.findMany({
        where: { projectId: project.id },
        orderBy: { createdAt: 'desc' },
        take: 20,
      }),
      this.prisma.run.findMany({
        where: {
          projectId: project.id,
          kind: { in: PUBLISH_KINDS },
        },
        orderBy: { createdAt: 'desc' },
        take: 10,
        include: {
          stages: { orderBy: { position: 'asc' } },
          approvals: true,
          fixRun: { select: { incidentId: true } },
        },
      }),
    ]);
    // "Install on this repo" when the Poof GitHub App can't reach it (the Repo access stage waits on this too).
    const installed = await this.github.isInstalled(project.repoPath).catch(() => false);
    const owner = project.repoPath.split('/')[0];
    return {
      enabled: this.config.publishEnabled,
      access: {
        installed,
        grantUrl: installed ? null : await this.github.grantUrl(owner, await this.github.listInstallations()),
      },
      project: {
        slug: project.slug,
        name: project.name,
        repoPath: project.repoPath,
        publishState: project.publishState,
        qaUrl: project.qaUrl,
        prodUrl: project.prodUrl,
        releasedSha: project.releasedSha,
        deploySpec: project.deploySpec,
      },
      // Without the spec: the page only needs to know whether and why.
      unpublish: await this.unpublishCheck(project).then(({ deployed, possible, reason }) => ({ deployed, possible, reason })),
      secrets: secrets.map((s) => ({
        name: s.name,
        set: !!s.setAt,
        setAt: s.setAt,
        qaAvailable: s.qaAvailable,
        qaSetAt: s.qaSetAt,
      })),
      releases,
      runs: runs.map((r) => ({
        id: r.id,
        kind: r.kind,
        state: r.state,
        prompt: r.prompt,
        prUrl: r.prUrl,
        /** Fix runs: the error whose page has the review. */
        incidentId: r.fixRun?.incidentId ?? null,
        error: r.error,
        createdAt: r.createdAt,
        // What the run proposes or ships; never the AWS job ids kept in stage.external.
        spec: (r.data as RunData | null)?.spec ?? null,
        sha: (r.data as RunData | null)?.sha ?? null,
        tag: (r.data as RunData | null)?.tag ?? null,
        logCheck: (r.data as RunData | null)?.logCheck ?? null,
        stages: r.stages.map((s) => ({
          key: s.key,
          position: s.position,
          status: s.status,
          detail: s.detail,
          output: s.output,
          startedAt: s.startedAt,
          endedAt: s.endedAt,
          label: STAGES[s.key as StageKey]?.label ?? s.key,
          type: STAGES[s.key as StageKey]?.kind,
        })),
      })),
    };
  }

  // ---------- commands ----------

  async start(slug: string) {
    this.requireEnabled();
    const project = await this.project(slug);
    if (!PUBLISHABLE.test(project.slug))
      throw new BadRequestException(
        `"${project.slug}" can't be used as an AWS name; rename the project`,
      );
    await this.requireIdle(project.id);
    const run = await this.createRun(
      project.id,
      'publish',
      `Publish ${project.name}`,
      {},
    );
    await this.prisma.project.update({
      where: { id: project.id },
      data: { publishState: 'publishing' },
    });
    void this.advance(run.id);
    return run;
  }

  async rollback(slug: string, env: 'qa' | 'prod', releaseId: string) {
    this.requireEnabled();
    if (env !== 'qa' && env !== 'prod')
      throw new BadRequestException('env must be qa or prod');
    const project = await this.project(slug);
    await this.requireIdle(project.id);
    const target = await this.prisma.release.findFirst({
      where: { id: releaseId, projectId: project.id },
    });
    if (!target || target.status === 'failed')
      throw new NotFoundException('No such successful release');
    // An image can't run on Lambda, nor a Lambda package on the host (D43).
    const live = await this.liveRuntime(project.id, env);
    if (live && live !== target.runtime)
      throw new ConflictException(
        `${env} runs on ${live} now and that release was built for ${target.runtime}; change runtime in poof.yaml and release again`,
      );
    const run = await this.createRun(
      project.id,
      'rollback',
      `Roll back ${env} to ${target.imageTag}`,
      { tag: target.imageTag, sha: target.sha, runtime: target.runtime as DeployRuntime },
      env,
    );
    void this.advance(run.id);
    return run;
  }

  /**
   * Takes the whole app down (QA and prod) and deletes its AWS resources: the project stack,
   * then a final database backup (kept 30 days), then everything on the projects host. The
   * project stays registered and can be published again. `confirm` must be the project's slug.
   */
  async unpublish(slug: string, confirm: unknown) {
    this.requireEnabled();
    const project = await this.project(slug);
    if (confirm !== project.slug)
      throw new BadRequestException(`Type "${project.slug}" to confirm`);
    if (!PUBLISHABLE.test(project.slug))
      throw new BadRequestException('invalid project name');
    const check = await this.unpublishCheck(project);
    if (!check.possible) throw new ConflictException(check.reason);
    // A run waiting on the owner (approval, secrets, promote) is cancelled: the app is going away.
    const active = await this.activeRun(project.id);
    if (active) await this.cancel(active.id);
    const run = await this.createRun(
      project.id,
      'unpublish',
      `Unpublish ${project.name}`,
      { spec: check.spec! },
    );
    void this.advance(run.id);
    return run;
  }

  /**
   * Whether the project can be unpublished, and with which spec. Covers partly deployed apps:
   * the spec is the applied one, or else the one from the last run that started Apply (a stack
   * may exist even when Apply failed). A run waiting on the owner doesn't block; one with a
   * stage running in AWS does, until that stage ends.
   */
  private async unpublishCheck(project: { id: string; deploySpec: unknown }): Promise<{
    /** Something was deployed to AWS (the page shows the Unpublish card). */
    deployed: boolean;
    possible: boolean;
    reason: string | null;
    spec?: DeploySpec;
  }> {
    const spec = await deployedSpec(this.prisma, project);
    if (!spec)
      return { deployed: false, possible: false, reason: 'Nothing was deployed to AWS yet' };
    const active = await this.activeRun(project.id);
    if (active?.state === 'running')
      return {
        deployed: true,
        possible: false,
        reason: 'A stage is running in AWS; unpublish once it finishes or fails',
      };
    return { deployed: true, possible: true, reason: null, spec };
  }

  /** Ends a run that waits on the owner. Its waiting stage fails as cancelled and can't be retried. */
  private async cancel(runId: string): Promise<void> {
    await this.locked(runId, async () => {
      const stages = await this.prisma.runStage.findMany({ where: { runId } });
      const cur = currentStage(stages);
      if (cur && cur.status === 'waiting') {
        await this.prisma.runStage.update({
          where: { id: cur.id },
          data: { status: 'failed', detail: CANCELLED, endedAt: new Date() },
        });
        await this.prisma.approval.updateMany({
          where: { runId, status: 'pending' },
          data: { status: 'rejected', decidedAt: new Date() },
        });
      }
      const { fixRunId } = await this.prisma.run.findUniqueOrThrow({ where: { id: runId } });
      if (fixRunId) await this.runs.backToReview(fixRunId, CANCELLED);
      await this.finish(runId);
    });
  }

  /** Runs `fn` with the run's lock, or a tick advancing it could write "waiting" back over the change. */
  private async locked(runId: string, fn: () => Promise<void>): Promise<void> {
    for (let i = 0; this.busy.has(runId) && i < 100; i++)
      await new Promise((r) => setTimeout(r, 50));
    if (this.busy.has(runId))
      throw new ConflictException('The run is busy; try again in a moment');
    this.busy.add(runId);
    try {
      await fn();
    } finally {
      this.busy.delete(runId);
    }
  }

  /** Approves whichever gate the run waits at: the publish approval, the promotion or a fix's review. */
  async approve(runId: string) {
    const gate = await this.waitingGate(runId);
    await this.prisma.approval.updateMany({
      where: { runId, gate, status: 'pending' },
      data: { status: 'approved', decidedAt: new Date() },
    });
    await this.advance(runId);
    return this.runSummary(runId);
  }

  async reject(runId: string) {
    if (await this.prisma.run.count({ where: { id: runId, kind: 'fix' } })) return this.rejectFix(runId);
    const gate = await this.waitingGate(runId);
    await this.prisma.approval.updateMany({
      where: { runId, gate, status: 'pending' },
      data: { status: 'rejected', decidedAt: new Date() },
    });
    const run = await this.prisma.run.findUniqueOrThrow({
      where: { id: runId },
      include: { project: true },
    });
    if (gate === 'publish' && run.prNumber) {
      await this.github
        .closePull(run.project.repoPath, run.prNumber)
        .catch(() => undefined);
      await this.github
        .deleteBranch(run.project.repoPath, run.branch)
        .catch(() => undefined);
    }
    await this.advance(runId);
    return this.runSummary(runId);
  }

  /** Closes a fix's PR and puts QA back, at its review or after a stage before the merge failed. */
  private async rejectFix(runId: string) {
    await this.locked(runId, async () => {
      const run = await this.prisma.run.findUniqueOrThrow({
        where: { id: runId },
        include: { project: true, stages: true, fixRun: true },
      });
      const cur = currentStage(run.stages);
      const open = cur?.status === 'failed' || (cur?.key === 'review' && cur.status === 'waiting');
      if (!open || !run.prNumber || run.fixRun?.state !== 'in_qa')
        throw new ConflictException('This fix is not waiting for you');
      await this.github.closePull(run.project.repoPath, run.prNumber);
      await this.github
        .deleteBranch(run.project.repoPath, run.fixRun.branch)
        .catch(() => undefined);
      await this.prisma.approval.updateMany({
        where: { runId },
        data: { status: 'rejected', decidedAt: new Date() },
      });
      if (cur.status === 'waiting')
        await this.prisma.runStage.update({
          where: { id: cur.id },
          data: { status: 'failed', detail: 'rejected', endedAt: new Date() },
        });
      await this.runs.settleRejected(run.fixRun.id);
      await this.finish(runId);
    });
    await this.restoreQa(runId);
    return this.runSummary(runId);
  }

  /** Re-runs the failed stage from scratch. */
  async retry(runId: string) {
    const run = await this.prisma.run.findUniqueOrThrow({
      where: { id: runId },
      include: { fixRun: true },
    });
    if (run.kind === 'fix') {
      if (run.fixRun?.state !== 'in_qa' && run.fixRun?.state !== 'merged')
        throw new ConflictException('This fix is no longer being released');
      await this.requireIdle(run.projectId);
    }
    const stages = await this.prisma.runStage.findMany({ where: { runId } });
    const cur = currentStage(stages);
    if (!cur || cur.status !== 'failed')
      throw new ConflictException('Only a failed run can be retried');
    if (isGate(cur.key))
      throw new ConflictException('A rejected run is final; start a new one');
    if (cur.detail === CANCELLED)
      throw new ConflictException('This run was cancelled by an unpublish; publish again instead');
    await this.prisma.runStage.update({
      where: { id: cur.id },
      data: {
        status: 'pending',
        detail: null,
        output: null,
        external: {},
        endedAt: null,
      },
    });
    await this.advance(runId);
    return this.runSummary(runId);
  }

  /**
   * Sets a project secret: the one QA and prod share, or with `env` a value only QA uses (D41).
   * The value goes to Secrets Manager only; it is never stored or returned.
   */
  async setSecret(slug: string, name: string, value: string, env?: 'qa') {
    this.requireEnabled();
    const project = await this.project(slug);
    const row = await this.prisma.projectSecret.findUnique({
      where: { projectId_name: { projectId: project.id, name } },
    });
    if (!row)
      throw new NotFoundException(
        `${name} isn't a secret of ${project.slug}'s deploy spec (or the stack isn't applied yet)`,
      );
    if (!value || value.length > 8192 || /[\r\n]/.test(value))
      throw new BadRequestException(
        'The value must be one line, 1–8192 characters',
      );
    if (env === 'qa' && !row.qaAvailable)
      throw new ConflictException(
        `${project.slug} gets separate QA secrets with its next release`,
      );
    await this.cloud.putSecret(
      project.slug,
      env ? `${env}/${name}` : name,
      value,
    );
    await this.prisma.projectSecret.update({
      where: { projectId_name: { projectId: project.id, name } },
      data: env ? { qaSetAt: new Date() } : { setAt: new Date() },
    });
    const active = await this.activeRun(project.id);
    if (active) void this.advance(active.id);
    return { name, set: true };
  }

  // ---------- engine ----------

  /** Advances every active run one step (or several, when stages pass immediately). */
  async tick(): Promise<void> {
    const active = await this.prisma.run.findMany({
      where: {
        kind: { in: PUBLISH_KINDS },
        state: { in: [...ACTIVE_PUBLISH_STATES] },
      },
      select: { id: true },
    });
    await Promise.all(active.map((r) => this.advance(r.id)));
  }

  async advance(runId: string): Promise<void> {
    if (this.busy.has(runId)) return;
    this.busy.add(runId);
    try {
      for (let guard = 0; guard < 30; guard++) {
        const run = await this.prisma.run.findUniqueOrThrow({
          where: { id: runId },
          include: { project: true, stages: { orderBy: { position: 'asc' } } },
        });
        const stage = currentStage(run.stages);
        if (!stage || stage.status === 'failed') {
          await this.finish(run.id);
          return;
        }
        let result: StepResult;
        let thrown: unknown;
        try {
          result = await this.handle(stage.key as StageKey, run, stage);
        } catch (e) {
          thrown = e;
          result = { status: 'failed', detail: (e as Error).message };
        }
        // A gate that fails without throwing is the owner saying no, not an error.
        const declined = !thrown && isGate(stage.key);
        if (result.status === 'failed' && !declined) {
          this.log.error({
            err: thrown ?? new PublishStageError(result.detail),
            stage: stage.key,
            runId,
            project: run.project.slug,
          });
        }
        await this.persist(run, stage, result);
        if (result.status !== 'passed' && result.status !== 'skipped') {
          await this.finish(run.id);
          return;
        }
      }
    } catch (e) {
      this.log.error({ err: e, runId });
    } finally {
      this.busy.delete(runId);
    }
  }

  private async persist(
    run: RunWithStages,
    stage: StageRow,
    r: StepResult,
  ): Promise<void> {
    const terminal =
      r.status === 'passed' || r.status === 'skipped' || r.status === 'failed';
    const external =
      'external' in r && r.external
        ? { ...(stage.external as Json | null), ...r.external }
        : undefined;
    await this.prisma.runStage.update({
      where: { id: stage.id },
      data: {
        status: r.status,
        detail: r.detail ?? stage.detail,
        output:
          'output' in r && r.output !== undefined ? r.output : stage.output,
        ...(external ? { external: external as Prisma.InputJsonValue } : {}),
        startedAt: stage.startedAt ?? new Date(),
        endedAt: terminal ? new Date() : null,
      },
    });
    if ('data' in r && r.data) {
      await this.prisma.run.update({
        where: { id: run.id },
        data: {
          data: {
            ...(run.data as Json | null),
            ...r.data,
          } as Prisma.InputJsonValue,
        },
      });
    }
    if ('skip' in r && r.skip?.length) {
      const allowed = STAGES[stage.key as StageKey].mayskip ?? [];
      const bad = r.skip.filter((k) => !allowed.includes(k));
      if (bad.length)
        throw new Error(`stage ${stage.key} may not skip ${bad.join(', ')}`);
      await this.prisma.runStage.updateMany({
        where: { runId: run.id, key: { in: r.skip }, status: 'pending' },
        data: { status: 'skipped', endedAt: new Date() },
      });
    }
    if (r.status !== stage.status || (r.detail && r.detail !== stage.detail)) {
      await this.runs.emit(run.id, {
        type: 'status',
        step: stage.key,
        detail: `${r.status}${r.detail ? `: ${r.detail}` : ''}`,
      });
    }
  }

  /** Recomputes the run's state from its stages, and the project's publish state when it ends. */
  private async finish(runId: string): Promise<void> {
    const run = await this.prisma.run.findUniqueOrThrow({
      where: { id: runId },
      include: { project: true, stages: true },
    });
    const state = runState(run.stages);
    const failed = run.stages.find((s) => s.status === 'failed');
    if (state !== run.state) {
      await this.prisma.run.update({
        where: { id: runId },
        data: { state, error: failed?.detail ?? null },
      });
    }
    const done = !(ACTIVE_PUBLISH_STATES as readonly string[]).includes(state);
    if (
      done &&
      run.kind === 'publish' &&
      run.project.publishState === 'publishing'
    ) {
      await this.prisma.project.update({
        where: { id: run.projectId },
        data: {
          publishState:
            state === 'live' || run.project.releasedSha
              ? 'published'
              : 'unpublished',
        },
      });
    }
  }

  private handle(
    key: StageKey,
    run: RunWithStages,
    stage: StageRow,
  ): Promise<StepResult> {
    const ctx = {
      run,
      stage,
      data: (run.data as RunData) ?? {},
      ext: (stage.external as StageExt | null) ?? {},
    };
    switch (key) {
      case 'repo_access':
        return this.repoAccess(ctx);
      case 'proposal':
        return this.proposal(ctx);
      case 'log_check':
        return this.logCheck(ctx);
      case 'spec_check':
        return this.specCheck(ctx);
      case 'preview':
        return this.preview(ctx);
      case 'approval':
        return this.gate(ctx, 'publish');
      case 'merge':
        return run.kind === 'fix' ? this.mergeFix(ctx) : this.merge(ctx);
      case 'review':
        return this.review(ctx);
      case 'apply':
        return this.apply(ctx);
      case 'build':
        return this.build(ctx);
      case 'secrets':
        return this.secrets(ctx);
      case 'release_qa':
        return this.release(ctx, 'qa');
      case 'test_qa':
        return this.check(ctx, 'qa');
      case 'promote':
        return this.gate(ctx, 'promote');
      case 'release_prod':
        return this.release(ctx, 'prod');
      case 'verify_prod':
        return this.check(ctx, 'prod');
      case 'destroy':
        return this.destroy(ctx);
      case 'final_backup':
        return this.hostStep(ctx, 'backup');
      case 'take_down':
        return this.hostStep(ctx, 'remove');
      case 'cleanup':
        return this.cleanup(ctx);
    }
  }

  // ---------- stages ----------

  private async repoAccess({ run }: Ctx): Promise<StepResult> {
    if (await this.github.isInstalled(run.project.repoPath))
      return { status: 'passed', detail: 'the Poof app can access the repo' };
    return {
      status: 'waiting',
      detail: `Install the Poof GitHub App on ${run.project.repoPath}: ${await this.github.installUrl()}`,
    };
  }

  /** The agentic stage: the factory agent makes the repo deployable and opens a PR. */
  private async proposal({ run, ext }: Ctx): Promise<StepResult> {
    if (ext.outcome === 'pr_opened') {
      return {
        status: 'passed',
        detail: `PR #${ext.prNumber} opened`,
        data: { specRef: run.branch },
      };
    }
    if (ext.outcome === 'no_changes') {
      // Already deployable: use poof.yaml on the default branch; there's no PR to merge.
      const sha = await this.github.branchSha(
        run.project.repoPath,
        run.project.defaultBranch,
      );
      return {
        status: 'passed',
        detail: 'no changes needed',
        data: { specRef: sha, sha },
        skip: ['merge'],
      };
    }
    if (ext.outcome === 'failed')
      return { status: 'failed', detail: ext.summary ?? 'the agent failed' };
    if (!this.agents.has(run.id)) {
      // Not running in this process (first call, or the API restarted): start the agent.
      const p = this.runAgent(run).finally(() => {
        this.agents.delete(run.id);
        void this.advance(run.id);
      });
      this.agents.set(run.id, p);
    }
    return {
      status: 'running',
      detail: 'the factory agent is making the repo deployable',
      external: { started: true },
    };
  }

  private async runAgent(run: RunWithStages): Promise<void> {
    const setOutcome = (o: Json) =>
      this.prisma.runStage.update({
        where: { runId_key: { runId: run.id, key: 'proposal' } },
        data: { external: o as Prisma.InputJsonValue },
      });
    try {
      const { connectionId, spec } = await this.connections.resolveForProject(
        run.projectId,
      );
      await this.prisma.run.update({
        where: { id: run.id },
        data: { agentConnectionId: connectionId },
      });
      const manifest = run.project.manifest as PoofManifest | null;
      const inv: WorkerInvocation = {
        runId: run.id,
        phase: 'implement',
        agent: spec,
        prompt: PROPOSAL_PROMPT,
        repo: {
          fullName: run.project.repoPath,
          baseBranch: run.project.defaultBranch,
          token: await this.github.repoScopedToken(run.project.repoPath),
        },
        branch: run.branch,
        verify: manifest?.factory?.verify,
        author: await this.github.botAuthor(),
      };
      const parse = createSseParser();
      for await (const chunk of this.worker.invoke(inv)) {
        for (const e of parse(chunk)) {
          await this.runs.record(run.id, e);
          if (e.type !== 'phase_result') continue;
          if (e.outcome === 'pr_opened' && e.pr) {
            await this.prisma.run.update({
              where: { id: run.id },
              data: {
                prNumber: e.pr.number,
                prUrl: e.pr.url,
                commitSha: e.commitSha ?? null,
                summary: e.summary,
                costUsd: e.costUsd ?? null,
              },
            });
            await setOutcome({ outcome: 'pr_opened', prNumber: e.pr.number });
          } else {
            // The Log check reads the summary, also when the repo needed no changes.
            await this.prisma.run.update({
              where: { id: run.id },
              data: { summary: e.summary },
            });
            await setOutcome({
              outcome: e.outcome === 'no_changes' ? 'no_changes' : 'failed',
              summary: e.summary,
            });
          }
          return;
        }
      }
      await setOutcome({
        outcome: 'failed',
        summary: 'the worker stream ended without a result',
      });
    } catch (e) {
      await setOutcome({ outcome: 'failed', summary: (e as Error).message });
    }
  }

  /** Shows the agent's report on error logging (D39). It warns and never fails: the owner decides. */
  private async logCheck({ run }: Ctx): Promise<StepResult> {
    const logCheck = parseLogCheck(run.summary);
    return {
      status: 'passed',
      detail: describeLogCheck(logCheck),
      data: { logCheck },
    };
  }

  /** Release runs: an unchanged deploy spec skips preview, approval and apply. */
  private async specCheck({ run, data }: Ctx): Promise<StepResult> {
    const spec = await this.specAt(run, data.sha!);
    if ('error' in spec) return { status: 'failed', detail: spec.error };
    const unchanged =
      run.project.deploySpec &&
      stable(spec.deploy) === stable(run.project.deploySpec);
    // Stacks from before D41 have no QA secrets: apply once more, with the usual approval.
    const addsQaSecrets =
      (await this.prisma.projectSecret.count({
        where: { projectId: run.projectId, qaAvailable: false },
      })) > 0;
    // On Lambda, QA keeps access to the shared keys until a stack without it is applied (D44).
    const isolatesQa =
      runtimeOf(spec.deploy) === 'lambda' &&
      !run.project.qaSecretsIsolated &&
      secretNames(spec.deploy).length > 0 &&
      (await this.qaOwnSecrets(run.projectId, spec.deploy));
    if (unchanged && !addsQaSecrets && !isolatesQa) {
      return {
        status: 'passed',
        detail: 'deploy spec unchanged',
        data: { spec: spec.deploy },
        skip: ['preview', 'approval', 'apply'],
      };
    }
    return {
      status: 'passed',
      detail: unchanged
        ? addsQaSecrets
          ? 'adds separate QA secrets: review the diff'
          : "takes away QA's access to the keys prod uses: review the diff"
        : 'deploy spec changed: review the diff',
      data: { spec: spec.deploy },
    };
  }

  private async preview({ run, data, ext }: Ctx): Promise<StepResult> {
    if (!ext.buildId) {
      let spec = data.spec;
      if (!spec) {
        const r = await this.specAt(run, data.specRef!);
        if ('error' in r) return { status: 'failed', detail: r.error };
        spec = r.deploy;
      }
      const qaOwnSecrets = await this.qaOwnSecrets(run.projectId, spec);
      const specKey = await this.uploadSpec(
        run,
        spec,
        await this.serving(run.projectId, spec),
        qaOwnSecrets,
      );
      const buildId = await this.cloud.startApply(
        'diff',
        specKey,
        this.poofCommit(),
      );
      return {
        status: 'running',
        detail: 'computing the cdk diff',
        external: { buildId },
        data: { spec, specKey, qaOwnSecrets },
      };
    }
    const status = await this.cloud.job(ext.buildId!);
    if (status === 'running') return { status: 'running' };
    const log = await this.cloud.jobLog(ext.buildId!);
    if (status === 'failed')
      return { status: 'failed', detail: 'cdk diff failed', output: tail(log) };
    const to = runtimeOf(data.spec!);
    const serving = await this.serving(run.projectId, data.spec!);
    const moves = serving.qa !== to || serving.prod !== to;
    return {
      status: 'passed',
      detail: moves
        ? `cdk diff ready; the app moves to ${to}: each address switches when you release there, prod when you promote`
        : 'cdk diff ready',
      output: extractDiff(log),
    };
  }

  private async gate(
    { run }: Ctx,
    gate: 'publish' | 'promote',
  ): Promise<StepResult> {
    if (gate === 'publish' && run.kind === 'publish' && run.prNumber) {
      const pr = await this.github.getPull(run.project.repoPath, run.prNumber);
      if (pr.merged)
        return {
          status: 'passed',
          detail: 'PR merged on GitHub',
          data: { mergedSha: pr.merge_commit_sha, sha: pr.merge_commit_sha },
        };
      if (pr.state === 'closed')
        return { status: 'failed', detail: 'PR closed on GitHub' };
    }
    const approval = await this.prisma.approval.findFirst({
      where: { runId: run.id, gate },
      orderBy: { createdAt: 'desc' },
    });
    if (!approval) {
      await this.prisma.approval.create({ data: { runId: run.id, gate } });
      return {
        status: 'waiting',
        detail:
          gate === 'publish'
            ? 'review the PR, the spec and the cdk diff'
            : 'try QA, then promote to prod',
      };
    }
    if (approval.status === 'approved')
      return { status: 'passed', detail: 'approved' };
    if (approval.status === 'rejected')
      return { status: 'failed', detail: 'rejected' };
    return { status: 'waiting' };
  }

  private async merge({ run, data }: Ctx): Promise<StepResult> {
    if (data.mergedSha)
      return {
        status: 'passed',
        detail: `merged ${data.mergedSha.slice(0, 7)}`,
        data: { sha: data.mergedSha },
      };
    if (!run.prNumber) return { status: 'failed', detail: 'no PR to merge' };
    const pr = await this.github.getPull(run.project.repoPath, run.prNumber);
    const sha =
      pr.merged && pr.merge_commit_sha
        ? pr.merge_commit_sha
        : await this.github.mergePull(
            run.project.repoPath,
            run.prNumber,
            'Make the app deployable (Poof Publish)',
          );
    await this.github
      .deleteBranch(run.project.repoPath, run.branch)
      .catch(() => undefined);
    await this.prisma.run.update({
      where: { id: run.id },
      data: { mergedSha: sha },
    });
    return {
      status: 'passed',
      detail: `merged ${sha.slice(0, 7)}`,
      data: { sha, mergedSha: sha },
    };
  }

  private async apply({ run, data, ext }: Ctx): Promise<StepResult> {
    if (!ext.buildId) {
      if (!data.specKey || !data.spec)
        return { status: 'failed', detail: 'no previewed spec to apply' };
      const buildId = await this.cloud.startApply(
        'deploy',
        data.specKey,
        this.poofCommit(),
      );
      return {
        status: 'running',
        detail: 'creating the project stack',
        external: { buildId },
      };
    }
    const status = await this.cloud.job(ext.buildId!);
    if (status === 'running') return { status: 'running' };
    const log = await this.cloud.jobLog(ext.buildId!);
    if (status === 'failed')
      return {
        status: 'failed',
        detail: 'cdk deploy failed',
        output: tail(log),
      };
    const out = await this.cloud.stackOutputs(run.project.slug);
    await this.prisma.project.update({
      where: { id: run.projectId },
      data: {
        qaUrl: out.QaSiteUrl ?? null,
        prodUrl: out.ProdSiteUrl ?? null,
        deploySpec: data.spec as unknown as Prisma.InputJsonValue,
        qaSecretsIsolated: !!data.qaOwnSecrets,
      },
    });
    for (const name of secretNames(data.spec!)) {
      await this.prisma.projectSecret.upsert({
        where: { projectId_name: { projectId: run.projectId, name } },
        create: { projectId: run.projectId, name, qaAvailable: true },
        update: { qaAvailable: true },
      });
    }
    return {
      status: 'passed',
      detail: 'project stack applied',
      output: tail(log, 4000),
    };
  }

  private async build({ run, data, ext }: Ctx): Promise<StepResult> {
    const spec =
      data.spec ?? (run.project.deploySpec as unknown as DeploySpec | null);
    if (!spec) return { status: 'failed', detail: 'no deploy spec' };
    if (!ext.buildId) {
      if (!data.sha) return { status: 'failed', detail: 'no commit to build' };
      const tag = `${data.sha.slice(0, 7)}-${randomBytes(4).toString('hex')}`;
      const sourceKey = `sources/${run.project.slug}/${tag}.zip`;
      await this.cloud.putObject(
        sourceKey,
        await this.github.zipball(run.project.repoPath, data.sha),
      );
      const svc = spec.services[0];
      const buildId = await this.cloud.startBuild({
        project: run.project.slug,
        tag,
        dockerfile: svc.dockerfile,
        context: svc.context,
        sourceKey,
        runtime: runtimeOf(spec),
      });
      return {
        status: 'running',
        detail: `building ${tag}`,
        external: { buildId },
        data: { tag, spec },
      };
    }
    const status = await this.cloud.job(ext.buildId!);
    if (status === 'running') return { status: 'running' };
    const log = await this.cloud.jobLog(ext.buildId!);
    if (status === 'failed')
      return {
        status: 'failed',
        detail: 'build failed',
        output: tail(log),
      };
    return {
      status: 'passed',
      detail: runtimeOf(spec) === 'lambda' ? `Lambda package ${data.tag}` : `image ${data.tag}`,
      output: tail(log, 4000),
    };
  }

  private async secrets({ run, data }: Ctx): Promise<StepResult> {
    const names = secretNames(
      data.spec ?? (run.project.deploySpec as unknown as DeploySpec),
    );
    if (!names.length) return { status: 'passed', detail: 'none needed' };
    const set = await this.prisma.projectSecret.findMany({
      where: {
        projectId: run.projectId,
        name: { in: names },
        setAt: { not: null },
      },
    });
    const missing = names.filter((n) => !set.some((s) => s.name === n));
    if (missing.length)
      return {
        status: 'waiting',
        detail: `set ${missing.join(', ')} on the Publish page`,
      };
    return { status: 'passed', detail: `${names.length} set` };
  }

  private async release(ctx: Ctx, env: 'qa' | 'prod'): Promise<StepResult> {
    const { run, data, ext } = ctx;
    if (
      !PUBLISHABLE.test(run.project.slug) ||
      !data.tag ||
      !/^[A-Za-z0-9._-]{1,128}$/.test(data.tag)
    ) {
      return { status: 'failed', detail: 'invalid project name or image tag' };
    }
    const spec =
      data.spec ?? (run.project.deploySpec as unknown as DeploySpec | null);
    if (!spec) return { status: 'failed', detail: 'no deploy spec' };
    const runtime = data.runtime ?? runtimeOf(spec);
    let output: string | undefined;
    if (!ext.released) {
      const r =
        runtime === 'lambda'
          ? await this.releaseToLambda(ctx, env, spec)
          : await this.releaseToHost(ctx, env);
      if (r.status === 'failed') {
        await this.prisma.release.create({
          data: {
            projectId: run.projectId,
            env,
            imageTag: data.tag,
            sha: data.sha ?? '',
            runId: run.id,
            runtime,
            status: 'failed',
          },
        });
      }
      if (r.status !== 'passed') return r;
      output = r.output;
    }
    // Moving to another runtime: the address follows only now that the app runs there (D43).
    const from = await this.liveRuntime(run.projectId, env);
    if (from && from !== runtime) {
      if (!ext.switchBuildId) {
        const serving = { ...(await this.serving(run.projectId, spec)), [env]: runtime };
        const buildId = await this.cloud.startApply(
          'deploy',
          await this.uploadSpec(
            run,
            spec,
            serving,
            await this.qaOwnSecrets(run.projectId, spec),
            `-${env}`,
          ),
          this.poofCommit(),
        );
        return {
          status: 'running',
          detail: `released; moving the ${env} address from ${from} to ${runtime} (CloudFront takes a few minutes)`,
          external: { released: true, switchBuildId: buildId },
        };
      }
      const status = await this.cloud.job(ext.switchBuildId);
      if (status === 'running') return { status: 'running' };
      const log = tail(await this.cloud.jobLog(ext.switchBuildId), 8000);
      if (status === 'failed')
        return {
          status: 'failed',
          detail: `released on ${runtime}, but the ${env} address didn't move; it still serves the old version on ${from}`,
          output: log,
        };
      output = log;
    }
    await this.cloud.recordRelease(run.project.slug, env, data.tag);
    await this.prisma.release.updateMany({
      where: { projectId: run.projectId, env, status: 'live' },
      data: { status: 'superseded' },
    });
    await this.prisma.release.create({
      data: {
        projectId: run.projectId,
        env,
        imageTag: data.tag,
        sha: data.sha ?? '',
        runId: run.id,
        runtime,
        status: 'live',
      },
    });
    if (env === 'prod') {
      await this.prisma.project.update({
        where: { id: run.projectId },
        data: { releasedSha: data.sha ?? null, publishState: 'published' },
      });
    }
    return { status: 'passed', detail: `${data.tag} live on ${env}`, output };
  }

  /** release.sh on the projects host. */
  private async releaseToHost(
    { run, data, ext }: Ctx,
    env: 'qa' | 'prod',
  ): Promise<ReleaseResult> {
    if (!ext.commandId) {
      const commandId = await this.cloud.release(
        run.project.slug,
        env,
        data.tag!,
      );
      return {
        status: 'running',
        detail: `releasing ${data.tag} to ${env}`,
        external: { commandId },
      };
    }
    const r = await this.cloud.command(ext.commandId);
    if (r.status === 'running') return { status: 'running' };
    const output = tail(`${r.stdout}\n${r.stderr}`.trim(), 8000);
    if (r.status === 'failed')
      return {
        status: 'failed',
        detail: lastLine(r.stderr) || lastLine(r.stdout) || 'release failed',
        output,
      };
    return { status: 'passed', output };
  }

  private async releaseToLambda(
    { run, stage, data, ext }: Ctx,
    env: 'qa' | 'prod',
    spec: DeploySpec,
  ): Promise<ReleaseResult> {
    const project = run.project.slug;
    const r = await lambdaRelease(
      this.cloud,
      { project, env, tag: data.tag!, spec },
      ext.lambda ?? {},
    );
    if (r.status === 'running')
      return { status: 'running', detail: r.detail, external: { lambda: r.state } };
    if (r.status === 'succeeded') return { status: 'passed' };
    const log = await this.cloud
      .lambdaLog(project, env, stage.startedAt ?? new Date(Date.now() - 600_000))
      .catch((e) => `couldn't read the app's log: ${(e as Error).message}`);
    return { status: 'failed', detail: r.detail, output: tail(log, 8000) };
  }

  /** The runtime of what an environment serves now, or null before its first release. */
  private async liveRuntime(
    projectId: string,
    env: 'qa' | 'prod',
  ): Promise<DeployRuntime | null> {
    const live = await this.prisma.release.findFirst({
      where: { projectId, env, status: 'live' },
    });
    return (live?.runtime as DeployRuntime | undefined) ?? null;
  }

  /** Where each address must point: at what is live there, or the spec's runtime before that. */
  private async serving(projectId: string, spec: DeploySpec) {
    const [qa, prod] = await Promise.all([
      this.liveRuntime(projectId, 'qa'),
      this.liveRuntime(projectId, 'prod'),
    ]);
    return { qa: qa ?? runtimeOf(spec), prod: prod ?? runtimeOf(spec) };
  }

  // ---------- unpublish ----------

  /** cdk destroy of the project stack, through the apply job (same pinned code, same CFN role). */
  private async destroy({ run, data, ext }: Ctx): Promise<StepResult> {
    if (!ext.buildId) {
      if (!data.spec)
        return { status: 'failed', detail: 'no deploy spec recorded for this project' };
      const specKey = await this.uploadSpec(
        run,
        data.spec,
        await this.serving(run.projectId, data.spec),
        false,
      );
      const buildId = await this.cloud.startApply(
        'destroy',
        specKey,
        this.poofCommit(),
      );
      return {
        status: 'running',
        detail: 'deleting the project stack (CloudFront takes several minutes)',
        external: { buildId },
        data: { specKey },
      };
    }
    const status = await this.cloud.job(ext.buildId);
    if (status === 'running') return { status: 'running' };
    const log = await this.cloud.jobLog(ext.buildId);
    if (status === 'failed')
      return { status: 'failed', detail: 'cdk destroy failed', output: tail(log) };
    // The addresses are gone now; nothing should link to them any more.
    await this.prisma.project.update({
      where: { id: run.projectId },
      data: { qaUrl: null, prodUrl: null },
    });
    return {
      status: 'passed',
      detail: 'project stack deleted: CloudFront, images or Lambda functions, secrets, parameters',
      output: tail(log, 4000),
    };
  }

  /** A command on the projects host: the final database backup, or removing the project. */
  private async hostStep(
    { run, data, ext }: Ctx,
    what: 'backup' | 'remove',
  ): Promise<StepResult> {
    const slug = run.project.slug;
    if (!PUBLISHABLE.test(slug))
      return { status: 'failed', detail: 'invalid project name' };
    // An app that only ever ran on Lambda has nothing on the host (D43).
    if (
      data.spec &&
      runtimeOf(data.spec) === 'lambda' &&
      !(await this.prisma.release.count({
        where: { projectId: run.projectId, runtime: 'ec2' },
      }))
    )
      return { status: 'passed', detail: 'nothing on the projects host: the app ran on Lambda' };
    if (!ext.commandId) {
      const commandId =
        what === 'backup'
          ? await this.cloud.backupProject(slug)
          : await this.cloud.removeProject(slug);
      return {
        status: 'running',
        detail: what === 'backup' ? 'backing up the databases' : 'removing the project from the host',
        external: { commandId },
      };
    }
    const r = await this.cloud.command(ext.commandId);
    if (r.status === 'running') return { status: 'running' };
    const output = tail(`${r.stdout}\n${r.stderr}`.trim(), 8000);
    if (r.status === 'failed')
      return {
        status: 'failed',
        detail: lastLine(r.stderr) || lastLine(r.stdout) || `${what} failed`,
        output,
      };
    const done = lastLine(r.stdout);
    const backedUp = /^BACKED_UP \S+ (\d+)$/.exec(done);
    const detail =
      what === 'remove'
        ? 'containers, routes, networks and data removed'
        : backedUp
          ? `${backedUp[1]} database(s) backed up to S3 (kept 30 days)`
          : 'no database to back up';
    return { status: 'passed', detail, output };
  }

  /** Deletes what lives outside the stack and resets the project to "not published". */
  private async cleanup({ run, data }: Ctx): Promise<StepResult> {
    const slug = run.project.slug;
    await this.cloud.deleteReleaseRecords(slug);
    const secrets = await this.prisma.projectSecret.findMany({
      where: { projectId: run.projectId },
    });
    const names = [
      ...secrets.flatMap((x) => [x.name, `qa/${x.name}`]),
      ...(data.spec?.postgres ? ['qa/db-password', 'prod/db-password'] : []),
    ];
    const left = await this.cloud.remainingSecrets(slug, names);
    await this.prisma.$transaction([
      this.prisma.release.updateMany({
        where: { projectId: run.projectId, status: 'live' },
        data: { status: 'superseded' },
      }),
      this.prisma.projectSecret.deleteMany({ where: { projectId: run.projectId } }),
      this.prisma.project.update({
        where: { id: run.projectId },
        data: {
          publishState: 'unpublished',
          qaUrl: null,
          prodUrl: null,
          deploySpec: Prisma.DbNull,
          releasedSha: null,
          qaSecretsIsolated: false,
        },
      }),
    ]);
    return {
      status: 'passed',
      detail: left.length
        ? `unpublished; still in Secrets Manager (scheduled for deletion?): ${left.join(', ')}`
        : 'unpublished; nothing left in AWS but the final backup',
    };
  }

  /** Outside-in check through CloudFront: the health path and the home page answer. */
  private async check(
    { run, data, ext }: Ctx,
    env: 'qa' | 'prod',
  ): Promise<StepResult> {
    const base = env === 'qa' ? run.project.qaUrl : run.project.prodUrl;
    if (!base) return { status: 'failed', detail: `no ${env} address` };
    const spec =
      data.spec ?? (run.project.deploySpec as unknown as DeploySpec | null);
    const health = spec?.services[0]?.health ?? '/';
    const results = await Promise.all(
      [health, '/'].map((p) => probe(`${base}${p}`)),
    );
    if (results.every((r) => r.ok))
      return { status: 'passed', detail: `${health} and / answer on ${env}` };
    const attempts = (ext.attempts ?? 0) + 1;
    const why = results.find((r) => !r.ok)!.detail;
    if (attempts >= 6)
      return { status: 'failed', detail: `${env} didn't answer: ${why}` };
    return {
      status: 'running',
      detail: `waiting for ${env} to answer (${attempts}/6): ${why}`,
      external: { attempts },
    };
  }

  // ---------- release runs on merge ----------

  /** A new commit on a published project's default branch starts a release run (D37). */
  async watchMerges(): Promise<void> {
    if (this.watching) return;
    this.watching = true;
    try {
      await this.watchProjects();
    } finally {
      this.watching = false;
    }
  }

  private async watchProjects(): Promise<void> {
    const projects = await this.prisma.project.findMany({
      where: { publishState: 'published' },
    });
    for (const p of projects) {
      try {
        const fix = await this.prisma.run.findFirst({
          where: { projectId: p.id, kind: 'change', incidentId: { not: null }, state: 'awaiting_code_approval' },
          orderBy: { createdAt: 'desc' },
        });
        if (await this.activeRun(p.id)) {
          if (fix) await this.runs.setHold(fix, 'another release of this app is in progress');
          continue;
        }
        const head = await this.github.branchSha(p.repoPath, p.defaultBranch);
        if (head === p.releasedSha) {
          if (fix) await this.takeFixToQa(p, fix, head);
          continue;
        }
        // Approving the fix would ship those changes too, so it isn't one decision.
        if (fix) await this.runs.setHold(fix, `${p.defaultBranch} has changes that aren't on prod yet`);
        const last = await this.prisma.run.findFirst({
          where: { projectId: p.id, kind: { in: ['publish', 'release', 'fix'] } },
          orderBy: { createdAt: 'desc' },
        });
        if ((last?.data as RunData | null)?.sha === head) continue; // already tried; the owner can retry it
        const run = await this.createRun(
          p.id,
          'release',
          `Release ${head.slice(0, 7)}`,
          { sha: head },
        );
        void this.advance(run.id);
      } catch (e) {
        this.log.warn({ err: e, project: p.slug });
      }
    }
  }

  // ---------- fixes: QA first, then one review (D44) ----------

  /**
   * Starts the release of a proven fix from its PR, when it may run on QA before the owner has
   * seen it. Otherwise it records why not, and the fix keeps the two approvals. Asked again every
   * minute, so a fix goes ahead once what held it back is gone.
   */
  private async takeFixToQa(p: Project, fix: Run, head: string): Promise<void> {
    const spec = p.deploySpec as unknown as DeploySpec | null;
    if (!spec || !fix.prNumber) return;
    const hold = (reason: string) => this.runs.setHold(fix, reason);

    const secrets = await this.prisma.projectSecret.findMany({ where: { projectId: p.id } });
    const shared = sharedKeys(spec, secrets, p.qaSecretsIsolated);
    if (shared) return hold(shared);
    const proof = await this.prisma.runEvent.findFirst({
      where: { runId: fix.id, type: 'proof' },
      orderBy: { seq: 'desc' },
    });
    if (!(proof?.payload as { ok?: boolean } | undefined)?.ok) return hold('no test proves it');

    const pr = await this.github.getPull(p.repoPath, fix.prNumber);
    if (pr.merged || pr.state === 'closed') return; // RunsService notices
    if (pr.head.sha !== fix.commitSha) return hold('its PR has commits that Poof did not test');
    if (pr.mergeable === false) return hold(`it conflicts with ${p.defaultBranch}`);
    const risky = protectedChange(await this.github.pullFiles(p.repoPath, fix.prNumber), spec);
    if (risky) return hold(risky);

    // GitHub keeps a test merge of every open PR: exactly what merging would put on the branch.
    if (!pr.merge_commit_sha || pr.mergeable === null) return;
    const merge = await this.github.commit(p.repoPath, pr.merge_commit_sha);
    if (merge.parents[0] !== head || merge.parents[1] !== pr.head.sha) return; // not up to date yet

    const run = await this.prisma.$transaction(async (tx) => {
      // The owner may have approved or rejected it meanwhile.
      const { count } = await tx.run.updateMany({
        where: { id: fix.id, state: 'awaiting_code_approval' },
        data: { state: 'in_qa', data: {} },
      });
      if (!count) return null;
      return tx.run.create({
        data: {
          projectId: p.id,
          kind: 'fix',
          prompt: `Fix: ${mergeTitle(fix)}`,
          origin: 'publish',
          branch: fix.branch,
          state: 'running',
          fixRunId: fix.id,
          prNumber: fix.prNumber,
          prUrl: fix.prUrl,
          data: {
            sha: pr.merge_commit_sha,
            headSha: pr.head.sha,
            baseSha: head,
            tree: merge.tree,
            spec,
          } as unknown as Prisma.InputJsonValue,
          stages: { create: stagesFor('fix').map((key, position) => ({ key, position })) },
        },
      });
    });
    if (!run) return;
    await this.runs.emit(fix.id, { type: 'status', step: 'qa', detail: 'building the fix and releasing it to QA' });
    void this.advance(run.id);
  }

  /** The one approval of a fix: its code and its way to prod. */
  private async review({ run, data, ext }: Ctx): Promise<StepResult> {
    const approval =
      (await this.prisma.approval.findFirst({ where: { runId: run.id, gate: 'fix' } })) ??
      (await this.prisma.approval.create({ data: { runId: run.id, gate: 'fix' } }));
    const approved = approval.status === 'approved';
    if (!approved && Date.now() - (ext.checkedAt ?? 0) < REVIEW_CHECK_MS) return { status: 'waiting' };
    const repo = run.project.repoPath;
    let pr: Awaited<ReturnType<GitHubService['getPull']>>;
    let moved: string | null;
    try {
      pr = await this.github.getPull(repo, run.prNumber!);
      moved = await this.fixMoved(run, data, pr);
    } catch (e) {
      // Not a reason to end the review; the next tick asks again.
      this.log.warn({ err: e, runId: run.id });
      return { status: 'waiting', detail: `${approved ? 'approved; it goes on when GitHub answers' : "can't check the PR on GitHub"}: ${(e as Error).message}` };
    }
    if (pr.merged) {
      // That approves the code, not prod: the ordinary release run asks for the promotion.
      await this.runs.settleMerged(run.fixRunId!, pr.merge_commit_sha, 'merged on GitHub');
      return { status: 'failed', detail: 'merged on GitHub: an ordinary release run takes it from here' };
    }
    if (pr.state === 'closed') {
      await this.runs.settleRejected(run.fixRunId!, 'PR closed on GitHub');
      void this.restoreQa(run.id);
      return { status: 'failed', detail: 'PR closed on GitHub' };
    }
    if (moved) return this.handBack(run, moved);
    if (approved) return { status: 'passed', detail: 'approved' };
    return {
      status: 'waiting',
      detail: 'try the fix on QA, then approve it for prod or reject it',
      external: { checkedAt: Date.now() },
    };
  }

  /** Merges the approved PR, and lets prod have the build from QA only if the code is identical. */
  private async mergeFix({ run, data }: Ctx): Promise<StepResult> {
    const repo = run.project.repoPath;
    const pr = await this.github.getPull(repo, run.prNumber!);
    let sha = pr.merged ? pr.merge_commit_sha : null;
    if (!sha) {
      const moved = await this.fixMoved(run, data, pr);
      if (moved) return this.handBack(run, moved);
      const fix = await this.prisma.run.findUniqueOrThrow({ where: { id: run.fixRunId! } });
      sha = await this.github.mergePull(repo, run.prNumber!, mergeTitle(fix), data.headSha);
    }
    const fix = await this.prisma.run.findUniqueOrThrow({ where: { id: run.fixRunId! } });
    if (fix.state !== 'merged') await this.runs.settleMerged(fix.id, sha, sha);
    await this.github.deleteBranch(repo, run.branch).catch(() => undefined);
    if ((await this.github.commit(repo, sha)).tree !== data.tree)
      return {
        status: 'failed',
        detail: `${run.project.defaultBranch} changed during the merge, so this isn't the code QA ran: an ordinary release run takes it from here`,
      };
    // QA runs this code already; its release now has a commit that stays on the branch.
    await this.prisma.release.updateMany({ where: { runId: run.id, env: 'qa' }, data: { sha } });
    await this.prisma.run.update({ where: { id: run.id }, data: { mergedSha: sha } });
    return { status: 'passed', detail: `merged ${sha.slice(0, 7)}`, data: { sha, mergedSha: sha } };
  }

  /** Why what runs on QA is no longer what merging would ship, or null. */
  private async fixMoved(run: RunWithStages, data: RunData, pr: { head: { sha: string } }): Promise<string | null> {
    if (pr.head.sha !== data.headSha) return 'its PR has commits that Poof did not test';
    const head = await this.github.branchSha(run.project.repoPath, run.project.defaultBranch);
    return head === data.baseSha ? null : `${run.project.defaultBranch} changed after the fix was built`;
  }

  /** Ends the fix run and leaves its PR to the two approvals, until it can go to QA again. */
  private async handBack(run: RunWithStages, reason: string): Promise<StepResult> {
    await this.runs.backToReview(run.fixRunId!, reason);
    void this.restoreQa(run.id);
    return { status: 'failed', detail: reason };
  }

  /** Releases what QA ran before a fix that didn't make it. */
  private async restoreQa(fixRunId: string): Promise<void> {
    try {
      // The fix run ends first, or it would still count as the project's active run.
      await this.locked(fixRunId, () => this.finish(fixRunId));
      const mine = await this.prisma.release.findFirst({
        where: { runId: fixRunId, env: 'qa', status: 'live' },
        include: { project: true },
      });
      if (!mine || mine.project.publishState !== 'published' || (await this.activeRun(mine.projectId))) return;
      const dropped = await this.prisma.run.findMany({
        where: { projectId: mine.projectId, kind: 'fix', state: { not: 'live' } },
        select: { id: true },
      });
      const before = await this.prisma.release.findFirst({
        where: {
          projectId: mine.projectId,
          env: 'qa',
          status: 'superseded',
          runtime: mine.runtime,
          createdAt: { lt: mine.createdAt },
          OR: [{ runId: null }, { runId: { notIn: dropped.map((r) => r.id) } }],
        },
        orderBy: { createdAt: 'desc' },
      });
      if (!before) return;
      const run = await this.createRun(
        mine.projectId,
        'rollback',
        `Put QA back to ${before.imageTag}`,
        { tag: before.imageTag, sha: before.sha, runtime: before.runtime as DeployRuntime },
        'qa',
      );
      void this.advance(run.id);
    } catch (e) {
      this.log.error({ err: e, runId: fixRunId });
    }
  }

  // ---------- helpers ----------

  private async createRun(
    projectId: string,
    kind: RunKind,
    prompt: string,
    data: RunData,
    env?: 'qa' | 'prod',
  ) {
    const run = await this.prisma.run.create({
      data: {
        projectId,
        kind,
        prompt,
        origin: 'publish',
        branch: 'n/a',
        state: 'running',
        data: data as unknown as Prisma.InputJsonValue,
        stages: {
          create: stagesFor(kind, env).map((key, position) => ({
            key,
            position,
          })),
        },
      },
    });
    if (kind === 'publish') {
      const branch = `poof/publish-${run.id.slice(0, 8)}`;
      await this.prisma.run.update({ where: { id: run.id }, data: { branch } });
      return { ...run, branch };
    }
    return run;
  }

  private async specAt(
    run: RunWithStages,
    ref: string,
  ): Promise<{ deploy: DeploySpec } | { error: string }> {
    const text = await this.github.readFileAt(
      run.project.repoPath,
      'poof.yaml',
      ref,
    );
    if (text === null)
      return { error: `poof.yaml not found at ${ref.slice(0, 12)}` };
    // Only deploy: matters here; a poof.yaml the proposal created may have nothing else.
    const parsed = parseDeploySection(text);
    if (!parsed.ok)
      return { error: `poof.yaml is invalid: ${parsed.errors.join('; ')}` };
    return { deploy: parsed.deploy };
  }

  /** The spec as the apply job reads it: the project's slug as its name (JSON is valid YAML). */
  private async uploadSpec(
    run: RunWithStages,
    spec: DeploySpec,
    serving: Record<'qa' | 'prod', DeployRuntime>,
    qaOwnSecrets: boolean,
    suffix = '',
  ): Promise<string> {
    const key = `specs/${run.project.slug}/${run.id}${suffix}.yaml`;
    await this.cloud.putObject(
      key,
      JSON.stringify({ name: run.project.slug, deploy: spec, serving, qaOwnSecrets }),
    );
    return key;
  }

  /** Whether every secret of the spec has a QA value, so QA needs none of the shared ones. */
  private async qaOwnSecrets(projectId: string, spec: DeploySpec): Promise<boolean> {
    const names = secretNames(spec);
    const set = await this.prisma.projectSecret.count({
      where: { projectId, name: { in: names }, qaAvailable: true, qaSetAt: { not: null } },
    });
    return set === names.length;
  }

  private poofCommit(): string {
    if (!this.config.poofCommit)
      throw new Error(
        "Poof's own commit is unknown (POOF_COMMIT), so the apply job can't check out the stack code",
      );
    return this.config.poofCommit;
  }

  private requireEnabled(): void {
    if (!this.config.publishEnabled) {
      throw new BadRequestException(
        'Publish needs the projects platform (PoofProjects stack); it is off on this Poof',
      );
    }
  }

  private async project(slug: string) {
    const p = await this.prisma.project.findUnique({ where: { slug } });
    if (!p) throw new NotFoundException(`No project "${slug}"`);
    return p;
  }

  private activeRun(projectId: string) {
    return this.prisma.run.findFirst({
      where: {
        projectId,
        kind: { in: PUBLISH_KINDS },
        state: { in: [...ACTIVE_PUBLISH_STATES] },
      },
    });
  }

  private async requireIdle(projectId: string): Promise<void> {
    if (await this.activeRun(projectId))
      throw new ConflictException(
        'This project already has a publish, release, rollback or unpublish in progress',
      );
  }

  private async waitingGate(runId: string): Promise<'publish' | 'promote' | 'fix'> {
    const stages = await this.prisma.runStage.findMany({ where: { runId } });
    const cur = currentStage(stages);
    if (cur?.status === 'waiting' && cur.key === 'approval') return 'publish';
    if (cur?.status === 'waiting' && cur.key === 'promote') return 'promote';
    if (cur?.status === 'waiting' && cur.key === 'review') return 'fix';
    throw new ConflictException('This run is not waiting for an approval');
  }

  private async runSummary(runId: string) {
    return this.prisma.run.findUniqueOrThrow({
      where: { id: runId },
      include: { stages: { orderBy: { position: 'asc' } } },
    });
  }
}

type ReleaseResult =
  | { status: 'passed'; output?: string }
  | Extract<StepResult, { status: 'running' | 'waiting' | 'failed' }>;

type RunWithStages = Prisma.RunGetPayload<{
  include: { project: true; stages: true };
}>;
type StageRow = RunWithStages['stages'][number];
interface Ctx {
  run: RunWithStages;
  stage: StageRow;
  data: RunData;
  ext: StageExt;
}

/** The part of the apply job's log a person needs: from the stack header to the summary. */
export function extractDiff(log: string): string {
  const start = log.indexOf('Stack PoofProject-');
  const end = log.indexOf('Number of stacks with differences');
  if (start === -1) return tail(log, 8000);
  const lineEnd =
    end === -1 ? log.length : log.indexOf('\n', end) + 1 || log.length;
  return log.slice(start, lineEnd).replace(/\d{12}/g, '<account>');
}

async function probe(url: string): Promise<{ ok: boolean; detail: string }> {
  try {
    const res = await fetch(url, {
      redirect: 'follow',
      signal: AbortSignal.timeout(10_000),
    });
    return {
      ok: res.status < 400,
      detail: `${res.status} from ${new URL(url).pathname}`,
    };
  } catch (e) {
    return {
      ok: false,
      detail: `${new URL(url).pathname}: ${(e as Error).message}`,
    };
  }
}

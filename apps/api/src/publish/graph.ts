/**
 * The Publish stage graph (D37 §4.6), declared as data. The orchestrator follows it, the
 * Publish page draws its pipeline from it, and a test checks the engine never leaves it.
 *
 * The outer flow is fixed; only `proposal` runs an agent (the factory, Claude Agent SDK).
 * Stages run in order. A stage can mark later ones skipped (e.g. an unchanged spec skips
 * preview, approval and apply), and gates wait for the owner.
 */

export type RunKind = 'publish' | 'release' | 'rollback' | 'unpublish' | 'fix';
/** Every run kind Publish owns (factory runs are the other kind of run). */
export const PUBLISH_KINDS: RunKind[] = ['publish', 'release', 'rollback', 'unpublish', 'fix'];
export type StageStatus =
  'pending' | 'running' | 'waiting' | 'passed' | 'failed' | 'skipped';
export type StageKey =
  | 'repo_access'
  | 'proposal'
  | 'log_check'
  | 'spec_check'
  | 'preview'
  | 'approval'
  | 'merge'
  | 'apply'
  | 'build'
  | 'secrets'
  | 'release_qa'
  | 'test_qa'
  | 'promote'
  | 'review'
  | 'release_prod'
  | 'verify_prod'
  | 'destroy'
  | 'final_backup'
  | 'take_down'
  | 'cleanup';

export interface StageDef {
  key: StageKey;
  label: string;
  /** agent: an agentic loop; gate: waits for the owner; job: deterministic work in AWS or GitHub. */
  kind: 'agent' | 'gate' | 'job' | 'check';
  /** Stages this one may mark skipped when it passes. */
  mayskip?: StageKey[];
}

export const STAGES: Record<StageKey, StageDef> = {
  repo_access: { key: 'repo_access', label: 'Repo access', kind: 'check' },
  proposal: {
    key: 'proposal',
    label: 'Proposal PR',
    kind: 'agent',
    mayskip: ['merge'],
  },
  log_check: { key: 'log_check', label: 'Log check', kind: 'check' },
  spec_check: {
    key: 'spec_check',
    label: 'Spec check',
    kind: 'check',
    mayskip: ['preview', 'approval', 'apply'],
  },
  preview: { key: 'preview', label: 'Preview (cdk diff)', kind: 'job' },
  approval: { key: 'approval', label: 'Approval', kind: 'gate' },
  merge: { key: 'merge', label: 'Merge', kind: 'job' },
  apply: { key: 'apply', label: 'Apply', kind: 'job' },
  build: { key: 'build', label: 'Build', kind: 'job' },
  secrets: { key: 'secrets', label: 'Secrets', kind: 'gate' },
  release_qa: { key: 'release_qa', label: 'Release QA', kind: 'job' },
  test_qa: { key: 'test_qa', label: 'Test QA', kind: 'check' },
  promote: { key: 'promote', label: 'Promote', kind: 'gate' },
  // fix: the only gate, for the code and for prod
  review: { key: 'review', label: 'Review', kind: 'gate' },
  release_prod: { key: 'release_prod', label: 'Release prod', kind: 'job' },
  verify_prod: { key: 'verify_prod', label: 'Verify prod', kind: 'check' },
  // unpublish
  destroy: { key: 'destroy', label: 'Delete AWS stack', kind: 'job' },
  final_backup: { key: 'final_backup', label: 'Final backup', kind: 'job' },
  take_down: { key: 'take_down', label: 'Take down', kind: 'job' },
  cleanup: { key: 'cleanup', label: 'Clean up', kind: 'check' },
};

const RELEASE_TAIL: StageKey[] = [
  'build',
  'secrets',
  'release_qa',
  'test_qa',
  'promote',
  'release_prod',
  'verify_prod',
];

/** The stages of a run, in order. Apply comes before build: it creates the image repository. */
export function stagesFor(kind: RunKind, env?: 'qa' | 'prod'): StageKey[] {
  switch (kind) {
    case 'publish':
      return [
        'repo_access',
        'proposal',
        'log_check',
        'preview',
        'approval',
        'merge',
        'apply',
        ...RELEASE_TAIL,
      ];
    case 'release':
      return ['spec_check', 'preview', 'approval', 'apply', ...RELEASE_TAIL];
    case 'rollback':
      return env === 'qa'
        ? ['release_qa', 'test_qa']
        : ['release_prod', 'verify_prod'];
    // The PR is released to QA before it's merged; prod gets the package that ran there (D44).
    case 'fix':
      return ['build', 'release_qa', 'test_qa', 'review', 'merge', 'release_prod', 'verify_prod'];
    // Deleting the stack first removes CloudFront, so traffic (and the site check) stops before
    // the final backup; only then is the data on the host removed.
    case 'unpublish':
      return ['destroy', 'final_backup', 'take_down', 'cleanup'];
  }
}

/** Pure: the stage to work on next, or null when the run is finished or stuck. */
export function currentStage<
  T extends { key: string; status: string; position: number },
>(stages: T[]): T | null {
  const sorted = [...stages].sort((a, b) => a.position - b.position);
  const next = sorted.find(
    (s) => s.status !== 'passed' && s.status !== 'skipped',
  );
  return next ?? null;
}

/** Gates that end the run when the owner says no. (The secrets gate only waits.) */
export const isGate = (key: string): boolean =>
  key === 'approval' || key === 'promote' || key === 'review';

/** Pure: the run's state, derived from its stages. */
export function runState(
  stages: Array<{ key: string; status: string; position: number }>,
):
  | 'running'
  | 'awaiting_approval'
  | 'awaiting_promotion'
  | 'awaiting_review'
  | 'waiting'
  | 'live'
  | 'failed'
  | 'rejected' {
  const cur = currentStage(stages);
  if (!cur) return 'live';
  if (cur.status === 'failed')
    return isGate(cur.key) ? 'rejected' : 'failed';
  if (cur.status === 'waiting') {
    if (cur.key === 'approval') return 'awaiting_approval';
    if (cur.key === 'promote') return 'awaiting_promotion';
    if (cur.key === 'review') return 'awaiting_review';
    return 'waiting';
  }
  return 'running';
}

export const ACTIVE_PUBLISH_STATES = [
  'running',
  'awaiting_approval',
  'awaiting_promotion',
  'awaiting_review',
  'waiting',
] as const;

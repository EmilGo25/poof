/** Where an incident stands, for the Fixes page (D40 §4.7). Derived, so it can't drift from the runs. */
export type Phase =
  | 'review' // the fix waits for the owner: on QA (D44), or as a PR
  | 'stopped' // the fix failed on its way through QA, before the merge
  | 'promote' // the fix is on QA and waits for the owner
  | 'new'
  | 'returned' // seen again after a fix reached prod
  | 'fix_failed'
  | 'release_failed'
  | 'fixing'
  | 'testing' // on its way to QA, before the review
  | 'releasing'
  | 'shipped'
  | 'resolved'
  | 'ignored';

/** Most urgent first: what waits for the owner, then what needs a fix, then what is under way. */
export const PHASE_ORDER: Phase[] = ['review', 'promote', 'stopped', 'returned', 'new', 'fix_failed', 'release_failed', 'fixing', 'testing', 'releasing', 'shipped', 'resolved', 'ignored'];

/** Phases in which a new fix may start. */
export const FIXABLE: Phase[] = ['new', 'returned', 'fix_failed', 'release_failed'];

/** The old container may still log while the new one takes over. */
const SWAP_MS = 60_000;

export interface FixRelease {
  runId: string;
  state: string;
  /** When the release reached prod. */
  shippedAt: Date | null;
}

/** The run that takes a fix to QA and, once approved, to prod (D44). */
export interface FixPipeline {
  state: string;
  approved: boolean;
}

export function phaseOf(
  incident: { status: string; lastSeen: Date },
  latest: { state: string } | null,
  release: FixRelease | null,
  pipeline: FixPipeline | null = null,
): Phase {
  if (incident.status === 'resolved' || incident.status === 'ignored') return incident.status;
  switch (latest?.state) {
    case undefined:
      return 'new';
    case 'queued':
    case 'implementing':
      return 'fixing';
    case 'awaiting_code_approval':
      return 'review';
    case 'in_qa':
      if (pipeline?.state === 'awaiting_review') return 'review';
      if (pipeline?.state === 'failed') return 'stopped';
      return pipeline?.approved ? 'releasing' : 'testing';
    case 'merging':
      return 'releasing';
    case 'merged':
      if (release?.shippedAt) return incident.lastSeen.getTime() > release.shippedAt.getTime() + SWAP_MS ? 'returned' : 'shipped';
      if (release?.state === 'awaiting_promotion') return 'promote';
      if (release?.state === 'failed' || release?.state === 'rejected') return 'release_failed';
      return 'releasing';
    default:
      return 'fix_failed';
  }
}

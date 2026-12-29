/** Client for the Poof API (:4001). The owner's session cookie rides along (same-site, D2'). */
export const API_ORIGIN = process.env.NEXT_PUBLIC_POOF_API ?? "http://localhost:4001";

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/** A binary response as an object URL; the caller revokes it. */
export async function objectUrl(path: string): Promise<{ url: string; type: string }> {
  const res = await fetch(`${API_ORIGIN}${path}`, { credentials: "include" });
  if (!res.ok) throw new ApiError(res.statusText, res.status);
  const blob = await res.blob();
  return { url: URL.createObjectURL(blob), type: blob.type };
}

export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(`${API_ORIGIN}${path}`, {
    ...init,
    credentials: "include",
    headers: { "Content-Type": "application/json", ...init.headers },
  });
  if (!res.ok) {
    let message = res.statusText;
    try {
      const body = (await res.json()) as { message?: string | string[] };
      if (body.message) message = Array.isArray(body.message) ? body.message.join(", ") : body.message;
    } catch {
      /* not JSON */
    }
    throw new ApiError(message, res.status);
  }
  return (res.status === 204 ? undefined : await res.json()) as T;
}

export interface Health {
  ok: boolean;
  db: boolean;
  githubApp: { slug: string; url: string } | null;
  setupUrl: string;
  loginUrl: string;
}

export interface Me {
  login: string;
  avatarUrl: string;
}

export interface ProjectEnv {
  name: "prod" | "qa";
  port: number;
  /** The live AWS address once Publish has released this env; otherwise localhost:port. */
  url: string;
  up: boolean;
  /** True when url points at the env's release on AWS. */
  hosted: boolean;
}

export interface Project {
  id: string;
  slug: string;
  name: string;
  icon: string | null;
  repo: { provider: string; path: string; url: string };
  bootstrapState: "pending" | "open" | "merged";
  hasManifest: boolean;
  manifestErrors: string[];
  publish: { state: PublishState; qaUrl: string | null; prodUrl: string | null };
  /** Removable from Poof when nothing is in AWS (deployed: false) and no run is in progress. */
  removable: { deployed: boolean; possible: boolean; reason: string | null };
  environments: ProjectEnv[];
}

// ---- Publish (D37) ----

export type PublishState = "unpublished" | "publishing" | "published";

export type PublishRunState =
  | "running"
  | "awaiting_approval"
  | "awaiting_promotion"
  | "awaiting_review"
  | "waiting"
  | "live"
  | "failed"
  | "rejected";

export type StageStatus = "pending" | "running" | "waiting" | "passed" | "failed" | "skipped";

export interface PublishStage {
  key: string;
  label: string;
  type: "agent" | "gate" | "job" | "check";
  position: number;
  status: StageStatus;
  detail: string | null;
  output: string | null;
  startedAt: string | null;
  endedAt: string | null;
}

/** The agent's review of the app's error logging (D39). */
export interface LogCheck {
  reported: boolean;
  warn: boolean;
  items: Array<{ status: "ok" | "added" | "missing"; severity: "critical" | "high"; text: string }>;
}

export interface PublishRun {
  id: string;
  kind: "publish" | "release" | "rollback" | "unpublish" | "fix";
  state: PublishRunState;
  prompt: string;
  prUrl: string | null;
  /** Fix runs: the error whose page has the review. */
  incidentId: string | null;
  error: string | null;
  createdAt: string;
  spec: Record<string, unknown> | null;
  sha: string | null;
  tag: string | null;
  logCheck: LogCheck | null;
  stages: PublishStage[];
}

export interface Release {
  id: string;
  env: "qa" | "prod";
  imageTag: string;
  sha: string;
  runId: string | null;
  /** What it was built for: AWS Lambda, or the projects host (ec2). */
  runtime: "lambda" | "ec2";
  status: "live" | "superseded" | "failed";
  createdAt: string;
}

export interface PublishOverview {
  enabled: boolean;
  access: { installed: boolean; grantUrl: string | null };
  project: {
    slug: string;
    name: string;
    repoPath: string;
    publishState: PublishState;
    qaUrl: string | null;
    prodUrl: string | null;
    releasedSha: string | null;
    deploySpec: Record<string, unknown> | null;
  };
  /** Unpublish applies once anything reached AWS; a stage running in AWS blocks it for now. */
  unpublish: { deployed: boolean; possible: boolean; reason: string | null };
  /** `qaAvailable`: the app's stack has separate QA secrets. `qaSetAt` null: QA uses the shared value. */
  secrets: Array<{ name: string; set: boolean; setAt: string | null; qaAvailable: boolean; qaSetAt: string | null }>;
  releases: Release[];
  runs: PublishRun[];
}

export interface AvailableRepo {
  fullName: string;
  name: string;
  private: boolean;
  description: string | null;
  pushedAt: string | null;
  htmlUrl: string;
  registered: boolean;
  /** granted: the Poof GitHub App can reach it. needed: grant access on GitHub (grantUrl) first. */
  access: "granted" | "needed";
  grantUrl?: string;
}

export interface AvailableRepos {
  repos: AvailableRepo[];
  /** Where to give the app access to more repos, private ones included. */
  grantUrl: string;
}

export type RunState =
  | "queued"
  | "implementing"
  | "awaiting_code_approval"
  | "in_qa"
  | "merging"
  | "merged"
  | "no_changes"
  | "rejected"
  | "failed";

export interface Run {
  id: string;
  projectId: string;
  origin: string;
  prompt: string;
  state: RunState;
  branch: string;
  prNumber: number | null;
  prUrl: string | null;
  commitSha: string | null;
  mergedSha: string | null;
  incidentId?: string | null;
  checksState: "none" | "pending" | "success" | "failure";
  summary: string | null;
  error: string | null;
  costUsd: number | null;
  createdAt: string;
  updatedAt: string;
  project: { slug: string; name: string; icon: string | null; repoPath: string };
  approvals?: Array<{ id: string; gate: string; status: string; decidedAt: string | null }>;
  authSubscription?: boolean | null;
  agentConnection?: { id: string; label: string; agent: string; plan: string | null } | null;
}

/** The regression test of a fix, run on the old code and on the fix (D40). */
export interface Proof {
  ok: boolean;
  /** Why the test proves nothing; empty when ok. */
  reason: string;
  command: string;
  files: string[];
  fixedOutput: string;
  oldOutput: string;
}

export type RunEvent =
  | { ts: string; type: "status"; step: string; detail?: string }
  | { ts: string; type: "message"; text: string }
  | { ts: string; type: "action"; tool: string; summary: string }
  | { ts: string; type: "verify"; command: string; ok: boolean; output: string; attempt: number }
  | ({ ts: string; type: "proof"; attempt: number } & Proof)
  | ({ ts: string; type: "clip" } & Clip)
  | { ts: string; type: "no_clip"; reason: string }
  | {
      ts: string;
      type: "phase_result";
      outcome: "pr_opened" | "no_changes" | "failed" | "check_ok";
      summary: string;
      pr?: { number: number; url: string };
      filesChanged?: string[];
      verifyOk?: boolean;
      costUsd?: number;
      durationMs?: number;
    }
  | { ts: string; type: "auth"; agent: string; subscription: boolean; plan?: string; detail: string }
  | { ts: string; type: "error"; message: string };

// ---- Self-healing (D40) ----

export type IncidentPhase =
  | "review"
  | "promote"
  | "stopped"
  | "new"
  | "returned"
  | "fix_failed"
  | "release_failed"
  | "fixing"
  | "testing"
  | "releasing"
  | "shipped"
  | "resolved"
  | "ignored";

export interface Incident {
  id: string;
  project: { id: string; slug: string; name: string; icon: string | null; repoPath: string; qaUrl: string | null };
  env: "prod" | "qa";
  source: "log" | "health";
  errorType: string;
  message: string;
  count: number;
  firstSeen: string;
  lastSeen: string;
  liveSha: string | null;
  resolvedAt: string | null;
  phase: IncidentPhase;
  attemptCount: number;
  costUsd: number;
}

/** A recording of the error on the old code, or of the same steps with the fix (D42). */
export interface Clip {
  version: "old" | "fixed";
  problems: string[];
}

export interface FixAttempt
  extends Pick<Run, "id" | "state" | "prNumber" | "prUrl" | "checksState" | "summary" | "error" | "costUsd" | "createdAt"> {
  mergedAt: string | null;
  proof: Proof | null;
  clips: Clip[];
  /** Why there is no clip; null while there's nothing to say. */
  noClip: string | null;
  release: { runId: string; state: PublishRunState; shippedAt: string | null } | null;
  /** Why this fix needs two approvals (merge, then promote) instead of one. */
  hold: string | null;
  /** Its way through QA to prod with one review (D44); null when it takes two approvals. */
  pipeline: FixPipeline | null;
}

export interface FixPipeline {
  runId: string;
  state: PublishRunState;
  /** The stage it is at; null once all are done. */
  current: string | null;
  stages: Array<{ key: string; label: string; status: StageStatus; detail: string | null; output: string | null }>;
}

export interface IncidentDetail extends Incident {
  excerpt: string;
  attempts: FixAttempt[];
}

export interface IncidentsOverview {
  enabled: boolean;
  readTo: string | null;
  error: string | null;
  incidents: Incident[];
}

export interface AgentKind {
  kind: string;
  label: string;
  authKinds: Array<{ kind: string; label: string; howTo: string; placeholder: string; subscription: boolean }>;
}

export interface Connection {
  id: string;
  agent: string;
  agentLabel: string;
  authKind: string;
  authLabel: string;
  label: string;
  isDefault: boolean;
  status: "unverified" | "ok" | "error";
  statusDetail: string | null;
  plan: string | null;
  credentialSetAt: string;
  lastCheckedAt: string | null;
  lastUsedAt: string | null;
}

export interface AgentPolicy {
  agentConnectionId: string | null;
  maxBudgetUsd: number | null;
  maxTurns: number | null;
  disallowedTools: string[];
}

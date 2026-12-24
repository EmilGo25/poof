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
  url: string;
  up: boolean;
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
  environments: ProjectEnv[];
}

export interface AvailableRepo {
  fullName: string;
  name: string;
  private: boolean;
  description: string | null;
  pushedAt: string | null;
  htmlUrl: string;
  registered: boolean;
}

export type RunState =
  | "queued"
  | "implementing"
  | "awaiting_code_approval"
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
  checksState: "none" | "pending" | "success" | "failure";
  summary: string | null;
  error: string | null;
  costUsd: number | null;
  createdAt: string;
  updatedAt: string;
  project: { slug: string; name: string; icon: string | null; repoPath: string };
  approvals?: Array<{ id: string; gate: string; status: string; decidedAt: string | null }>;
}

export type RunEvent =
  | { ts: string; type: "status"; step: string; detail?: string }
  | { ts: string; type: "message"; text: string }
  | { ts: string; type: "action"; tool: string; summary: string }
  | { ts: string; type: "verify"; command: string; ok: boolean; output: string; attempt: number }
  | {
      ts: string;
      type: "phase_result";
      outcome: "pr_opened" | "no_changes" | "failed";
      summary: string;
      pr?: { number: number; url: string };
      filesChanged?: string[];
      verifyOk?: boolean;
      costUsd?: number;
      durationMs?: number;
    }
  | { ts: string; type: "error"; message: string };

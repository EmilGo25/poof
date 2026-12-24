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

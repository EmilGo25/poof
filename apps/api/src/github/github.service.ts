import { Injectable, Logger } from '@nestjs/common';
import { GitHubAppStore, type GitHubAppCredentials } from './github-app.store.js';
import { createAppJwt } from './jwt.js';

const API = 'https://api.github.com';

export interface GitHubUser {
  id: number;
  login: string;
  avatar_url: string;
  name: string | null;
}

export interface InstallationRepo {
  installationId: number;
  fullName: string;
  name: string;
  private: boolean;
  defaultBranch: string;
  description: string | null;
  pushedAt: string | null;
  htmlUrl: string;
}

export class GitHubError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/**
 * Thin GitHub REST client (no Octokit) for the GitHubProvider (D3, D9):
 * app-manifest conversion, owner OAuth, installation tokens, repo reads.
 */
@Injectable()
export class GitHubService {
  private readonly log = new Logger(GitHubService.name);
  private readonly tokenCache = new Map<number, { token: string; expiresAt: number }>();

  constructor(private readonly store: GitHubAppStore) {}

  private async request<T>(path: string, init: RequestInit & { token?: string } = {}): Promise<T> {
    const { token, headers, ...rest } = init;
    const res = await fetch(path.startsWith('http') ? path : `${API}${path}`, {
      ...rest,
      headers: {
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'poof',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
    });
    if (!res.ok) {
      const body = await res.text();
      throw new GitHubError(`GitHub ${rest.method ?? 'GET'} ${path} → ${res.status}: ${body.slice(0, 300)}`, res.status);
    }
    if (res.status === 204) return undefined as T;
    const type = res.headers.get('content-type') ?? '';
    return (type.includes('json') ? await res.json() : await res.text()) as T;
  }

  // ---- App manifest flow (creates the owner's GitHub App) ----

  /** Exchanges the temporary manifest code for the new app's credentials. */
  async convertManifest(code: string): Promise<GitHubAppCredentials> {
    return this.request<GitHubAppCredentials>(`/app-manifests/${encodeURIComponent(code)}/conversions`, {
      method: 'POST',
    });
  }

  // ---- Owner login (GitHub App user authorization) ----

  async authorizeUrl(redirectUri: string, state: string): Promise<string> {
    const app = await this.store.require();
    const u = new URL('https://github.com/login/oauth/authorize');
    u.searchParams.set('client_id', app.client_id);
    u.searchParams.set('redirect_uri', redirectUri);
    u.searchParams.set('state', state);
    return u.toString();
  }

  /** Exchanges an OAuth code for the user's identity. The user token is not kept. */
  async userFromOAuthCode(code: string, redirectUri: string): Promise<GitHubUser> {
    const app = await this.store.require();
    const tokenRes = await this.request<{ access_token?: string; error?: string; error_description?: string }>(
      'https://github.com/login/oauth/access_token',
      {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_id: app.client_id,
          client_secret: app.client_secret,
          code,
          redirect_uri: redirectUri,
        }),
      },
    );
    if (!tokenRes.access_token) {
      throw new GitHubError(`OAuth exchange failed: ${tokenRes.error_description ?? tokenRes.error}`, 401);
    }
    return this.request<GitHubUser>('/user', { token: tokenRes.access_token });
  }

  // ---- Installation access (the factory's repo tokens) ----

  private async appJwt(): Promise<string> {
    const app = await this.store.require();
    return createAppJwt(app.client_id, app.pem);
  }

  async installationToken(installationId: number): Promise<string> {
    const cached = this.tokenCache.get(installationId);
    if (cached && cached.expiresAt - Date.now() > 5 * 60_000) return cached.token;
    const res = await this.request<{ token: string; expires_at: string }>(
      `/app/installations/${installationId}/access_tokens`,
      { method: 'POST', token: await this.appJwt() },
    );
    this.tokenCache.set(installationId, { token: res.token, expiresAt: Date.parse(res.expires_at) });
    return res.token;
  }

  async listInstallationRepos(): Promise<InstallationRepo[]> {
    const installations = await this.request<Array<{ id: number }>>('/app/installations', {
      token: await this.appJwt(),
    });
    const repos: InstallationRepo[] = [];
    for (const inst of installations) {
      const token = await this.installationToken(inst.id);
      for (let page = 1; page <= 10; page++) {
        const res = await this.request<{
          repositories: Array<{
            full_name: string;
            name: string;
            private: boolean;
            default_branch: string;
            description: string | null;
            pushed_at: string | null;
            html_url: string;
          }>;
        }>(`/installation/repositories?per_page=100&page=${page}`, { token });
        for (const r of res.repositories) {
          repos.push({
            installationId: inst.id,
            fullName: r.full_name,
            name: r.name,
            private: r.private,
            defaultBranch: r.default_branch,
            description: r.description,
            pushedAt: r.pushed_at,
            htmlUrl: r.html_url,
          });
        }
        if (res.repositories.length < 100) break;
      }
    }
    return repos.sort((a, b) => (b.pushedAt ?? '').localeCompare(a.pushedAt ?? ''));
  }

  /** Raw text of a file on the default branch, or null when it doesn't exist. */
  async readFile(installationId: number, fullName: string, path: string): Promise<string | null> {
    const token = await this.installationToken(installationId);
    try {
      return await this.request<string>(`/repos/${fullName}/contents/${path}`, {
        token,
        headers: { Accept: 'application/vnd.github.raw+json' },
      });
    } catch (e) {
      if (e instanceof GitHubError && e.status === 404) return null;
      throw e;
    }
  }
}

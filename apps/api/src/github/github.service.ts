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

export interface Repo {
  fullName: string;
  name: string;
  private: boolean;
  defaultBranch: string;
  description: string | null;
  pushedAt: string | null;
  htmlUrl: string;
}

export interface InstallationRepo extends Repo {
  installationId: number;
}

export interface Installation {
  id: number;
  account: string;
  accountType: 'User' | 'Organization';
}

export interface PullFile {
  filename: string;
  previous_filename?: string;
  /** added | modified | removed | renamed | … */
  status: string;
  deletions: number;
}

interface GitHubRepo {
  full_name: string;
  name: string;
  private: boolean;
  default_branch: string;
  description: string | null;
  pushed_at: string | null;
  html_url: string;
}

const toRepo = (r: GitHubRepo): Repo => ({
  fullName: r.full_name,
  name: r.name,
  private: r.private,
  defaultBranch: r.default_branch,
  description: r.description,
  pushedAt: r.pushed_at,
  htmlUrl: r.html_url,
});

const byPushed = (a: Repo, b: Repo) => (b.pushedAt ?? '').localeCompare(a.pushedAt ?? '');

/**
 * Whether a GitHub response body is JSON. A file read with `Accept: application/vnd.github.raw+json`
 * comes back with that media type even though the body is the raw file (YAML, Markdown, …).
 */
export function isJsonBody(contentType: string | null): boolean {
  const type = (contentType ?? '').toLowerCase();
  return type.includes('json') && !type.includes('vnd.github.raw');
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
    return (isJsonBody(res.headers.get('content-type')) ? await res.json() : await res.text()) as T;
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

  /** Accounts (users or orgs) the app is installed on. */
  async listInstallations(): Promise<Installation[]> {
    const res = await this.request<Array<{ id: number; account: { login: string; type: string } | null }>>(
      '/app/installations',
      { token: await this.appJwt() },
    );
    return res
      .filter((i) => i.account)
      .map((i) => ({ id: i.id, account: i.account!.login, accountType: i.account!.type === 'Organization' ? 'Organization' : 'User' }));
  }

  async listInstallationRepos(installations?: Installation[]): Promise<InstallationRepo[]> {
    const repos: InstallationRepo[] = [];
    for (const inst of installations ?? (await this.listInstallations())) {
      const token = await this.installationToken(inst.id);
      for (let page = 1; page <= 10; page++) {
        const res = await this.request<{ repositories: GitHubRepo[] }>(
          `/installation/repositories?per_page=100&page=${page}`,
          { token },
        );
        for (const r of res.repositories) repos.push({ installationId: inst.id, ...toRepo(r) });
        if (res.repositories.length < 100) break;
      }
    }
    return repos.sort(byPushed);
  }

  /**
   * The owner's own public repositories, installed or not. GitHub doesn't let a GitHub App list
   * private repositories it isn't installed on, so those reach Poof only through the installation.
   * Read with an installation token when there is one (higher rate limit), else anonymously.
   */
  async listOwnerPublicRepos(login: string, installations?: Installation[]): Promise<Repo[]> {
    const first = (installations ?? (await this.listInstallations()))[0];
    const token = first ? await this.installationToken(first.id) : undefined;
    const repos: Repo[] = [];
    for (let page = 1; page <= 10; page++) {
      const res = await this.request<Array<GitHubRepo & { archived: boolean }>>(
        `/users/${encodeURIComponent(login)}/repos?type=owner&sort=pushed&per_page=100&page=${page}`,
        { token },
      );
      for (const r of res) if (!r.archived && !r.private) repos.push(toRepo(r));
      if (res.length < 100) break;
    }
    return repos.sort(byPushed);
  }

  /**
   * Where the owner grants the app access to more repositories of an account: the existing
   * installation's settings when there is one (GitHub has no URL that preselects a repo), else a new installation.
   */
  async grantUrl(account: string, installations: Installation[]): Promise<string> {
    const inst = installations.find((i) => i.account.toLowerCase() === account.toLowerCase());
    if (!inst) return this.installUrl();
    return inst.accountType === 'Organization'
      ? `https://github.com/organizations/${encodeURIComponent(inst.account)}/settings/installations/${inst.id}`
      : `https://github.com/settings/installations/${inst.id}`;
  }

  /** Installation that covers a repository. */
  async repoInstallationId(fullName: string): Promise<number> {
    const inst = await this.request<{ id: number }>(`/repos/${fullName}/installation`, { token: await this.appJwt() });
    return inst.id;
  }

  /**
   * A fresh installation token restricted to ONE repository (and the app's permissions),
   * handed to the factory worker for a single run (§4.2, §8.2). Not cached.
   */
  async repoScopedToken(fullName: string): Promise<string> {
    const installationId = await this.repoInstallationId(fullName);
    const res = await this.request<{ token: string }>(`/app/installations/${installationId}/access_tokens`, {
      method: 'POST',
      token: await this.appJwt(),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ repositories: [fullName.split('/')[1]] }),
    });
    return res.token;
  }

  private botIdentity?: { name: string; email: string };

  /** Commit author for factory commits: the app's bot user, e.g. poof-emilgo25[bot]. */
  async botAuthor(): Promise<{ name: string; email: string }> {
    if (this.botIdentity) return this.botIdentity;
    const app = await this.store.require();
    const name = `${app.slug}[bot]`;
    const user = await this.request<{ id: number }>(`/users/${encodeURIComponent(name)}`);
    this.botIdentity = { name, email: `${user.id}+${name}@users.noreply.github.com` };
    return this.botIdentity;
  }

  async getPull(fullName: string, number: number) {
    const token = await this.installationToken(await this.repoInstallationId(fullName));
    const pr = await this.request<{
      state: 'open' | 'closed';
      merged: boolean;
      merge_commit_sha: string | null;
      mergeable: boolean | null;
      head: { sha: string; ref: string };
    }>(`/repos/${fullName}/pulls/${number}`, { token });
    return pr;
  }

  /** Combined state of check runs + commit statuses on a commit: none | pending | success | failure. */
  async checksState(fullName: string, sha: string): Promise<'none' | 'pending' | 'success' | 'failure'> {
    const token = await this.installationToken(await this.repoInstallationId(fullName));
    const [runs, status] = await Promise.all([
      this.request<{ total_count: number; check_runs: Array<{ status: string; conclusion: string | null }> }>(
        `/repos/${fullName}/commits/${sha}/check-runs?per_page=100`,
        { token },
      ),
      this.request<{ total_count: number; state: string }>(`/repos/${fullName}/commits/${sha}/status`, { token }),
    ]);
    return combineChecks(runs.check_runs, status.total_count > 0 ? status.state : null);
  }

  /** Squash-merges. With `headSha`, GitHub refuses if the branch has moved since. */
  async mergePull(fullName: string, number: number, title: string, headSha?: string): Promise<string> {
    const token = await this.installationToken(await this.repoInstallationId(fullName));
    const res = await this.request<{ sha: string; merged: boolean }>(`/repos/${fullName}/pulls/${number}/merge`, {
      method: 'PUT',
      token,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ merge_method: 'squash', commit_title: `${title} (#${number})`, ...(headSha ? { sha: headSha } : {}) }),
    });
    return res.sha;
  }

  async closePull(fullName: string, number: number): Promise<void> {
    const token = await this.installationToken(await this.repoInstallationId(fullName));
    await this.request(`/repos/${fullName}/pulls/${number}`, {
      method: 'PATCH',
      token,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ state: 'closed' }),
    });
  }

  async deleteBranch(fullName: string, branch: string): Promise<void> {
    const token = await this.installationToken(await this.repoInstallationId(fullName));
    try {
      await this.request(`/repos/${fullName}/git/refs/heads/${branch}`, { method: 'DELETE', token });
    } catch (e) {
      if (!(e instanceof GitHubError && (e.status === 422 || e.status === 404))) throw e;
    }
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
  // ---- Publish (D37) ----

  private async repoToken(fullName: string): Promise<string> {
    return this.installationToken(await this.repoInstallationId(fullName));
  }

  /** Whether the Poof app is installed on the repo (Publish's first stage). */
  async isInstalled(fullName: string): Promise<boolean> {
    try {
      await this.repoInstallationId(fullName);
      return true;
    } catch (e) {
      if (e instanceof GitHubError && e.status === 404) return false;
      throw e;
    }
  }

  /** Where the owner installs the app on more repositories. */
  async installUrl(): Promise<string> {
    const app = await this.store.require();
    return `${app.html_url}/installations/new`;
  }

  /** Raw text of a file at a ref (branch or commit), or null when it doesn't exist. */
  async readFileAt(fullName: string, path: string, ref: string): Promise<string | null> {
    try {
      return await this.request<string>(`/repos/${fullName}/contents/${path}?ref=${encodeURIComponent(ref)}`, {
        token: await this.repoToken(fullName),
        headers: { Accept: 'application/vnd.github.raw+json' },
      });
    } catch (e) {
      if (e instanceof GitHubError && e.status === 404) return null;
      throw e;
    }
  }

  /** The commit a branch points to. */
  async branchSha(fullName: string, branch: string): Promise<string> {
    const r = await this.request<{ object: { sha: string } }>(`/repos/${fullName}/git/ref/heads/${encodeURIComponent(branch)}`, {
      token: await this.repoToken(fullName),
    });
    return r.object.sha;
  }

  /** A commit's parents and the id of its content: two commits with the same tree have the same files. */
  async commit(fullName: string, sha: string): Promise<{ tree: string; parents: string[] }> {
    const c = await this.request<{ tree: { sha: string }; parents: Array<{ sha: string }> }>(`/repos/${fullName}/git/commits/${sha}`, {
      token: await this.repoToken(fullName),
    });
    return { tree: c.tree.sha, parents: c.parents.map((p) => p.sha) };
  }

  /** What a pull request changes. GitHub lists at most 3000 files. */
  async pullFiles(fullName: string, number: number): Promise<PullFile[]> {
    const token = await this.repoToken(fullName);
    const files: PullFile[] = [];
    for (let page = 1; page <= 30; page++) {
      const res = await this.request<PullFile[]>(`/repos/${fullName}/pulls/${number}/files?per_page=100&page=${page}`, { token });
      files.push(...res);
      if (res.length < 100) break;
    }
    return files;
  }

  /** The repo at a commit, as GitHub's zip (one top-level folder). Poof uploads it for the image build. */
  async zipball(fullName: string, sha: string): Promise<Uint8Array> {
    if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error(`not a commit sha: ${sha}`);
    const res = await fetch(`${API}/repos/${fullName}/zipball/${sha}`, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'poof',
        'X-GitHub-Api-Version': '2022-11-28',
        Authorization: `Bearer ${await this.repoToken(fullName)}`,
      },
    });
    if (!res.ok) throw new GitHubError(`GitHub zipball ${fullName}@${sha} → ${res.status}`, res.status);
    return new Uint8Array(await res.arrayBuffer());
  }
}

/** Pure: fold check runs and the legacy combined status into one state. */
export function combineChecks(
  checkRuns: Array<{ status: string; conclusion: string | null }>,
  legacyState: string | null,
): 'none' | 'pending' | 'success' | 'failure' {
  if (checkRuns.length === 0 && !legacyState) return 'none';
  const bad = new Set(['failure', 'timed_out', 'cancelled', 'action_required', 'startup_failure']);
  if (checkRuns.some((r) => r.conclusion && bad.has(r.conclusion)) || legacyState === 'failure' || legacyState === 'error') {
    return 'failure';
  }
  if (checkRuns.some((r) => r.status !== 'completed') || legacyState === 'pending') return 'pending';
  return 'success';
}

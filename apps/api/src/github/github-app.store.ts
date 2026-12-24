import { Inject, Injectable } from '@nestjs/common';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { CONFIG, type PoofConfig } from '../config/config.js';

/** Credentials of the owner's GitHub App, created through the manifest flow. */
export interface GitHubAppCredentials {
  id: number;
  slug: string;
  client_id: string;
  client_secret: string;
  pem: string;
  html_url: string;
}

/**
 * Keeps the GitHub App credentials in `$POOF_HOME/github-app.json` (mode 600), or the file
 * `POOF_GITHUB_APP_FILE` names (a read-only Render secret file when hosted),
 * outside the repo. Never logged, never sent to the browser.
 */
@Injectable()
export class GitHubAppStore {
  private cached: GitHubAppCredentials | null | undefined;

  constructor(@Inject(CONFIG) private readonly config: PoofConfig) {}

  private get file(): string {
    return this.config.githubAppFile;
  }

  async get(): Promise<GitHubAppCredentials | null> {
    if (this.cached !== undefined) return this.cached;
    try {
      this.cached = JSON.parse(await readFile(this.file, 'utf8')) as GitHubAppCredentials;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      this.cached = null;
    }
    return this.cached;
  }

  async require(): Promise<GitHubAppCredentials> {
    const creds = await this.get();
    if (!creds) throw new Error('GitHub App is not set up yet: open /setup/github-app on the API');
    return creds;
  }

  async save(creds: GitHubAppCredentials): Promise<void> {
    await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
    const { id, slug, client_id, client_secret, pem, html_url } = creds;
    await writeFile(this.file, JSON.stringify({ id, slug, client_id, client_secret, pem, html_url }, null, 2), {
      mode: 0o600,
    });
    await chmod(this.file, 0o600);
    this.cached = { id, slug, client_id, client_secret, pem, html_url };
  }
}

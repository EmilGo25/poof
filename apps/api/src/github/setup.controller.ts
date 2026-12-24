import { Controller, Get, Header, Inject, NotFoundException, Query, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { checkState, issueState } from '../auth/oauth-state.js';
import { Public } from '../auth/public.decorator.js';
import { CONFIG, type PoofConfig } from '../config/config.js';
import { GitHubAppStore } from './github-app.store.js';
import { GitHubService } from './github.service.js';

const STATE_COOKIE = '__poof_manifest_state';

const escapeAttr = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/**
 * One-click creation of the owner's GitHub App via GitHub's app-manifest flow.
 * https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest
 */
@Controller('setup/github-app')
export class SetupController {
  constructor(
    @Inject(CONFIG) private readonly config: PoofConfig,
    private readonly store: GitHubAppStore,
    private readonly github: GitHubService,
  ) {}

  manifest() {
    return {
      name: `poof-${this.config.ownerLogin.toLowerCase()}`,
      url: this.config.shellOrigin,
      description: 'Poof: personal gateway and software factory (local POC).',
      redirect_url: `${this.config.apiOrigin}/setup/github-app/callback`,
      callback_urls: [`${this.config.apiOrigin}/auth/github/callback`],
      setup_url: this.config.shellOrigin,
      public: false,
      request_oauth_on_install: false,
      // Localhost can't receive webhooks (D2'): Poof polls instead.
      hook_attributes: { url: 'https://example.invalid/poof-webhooks', active: false },
      default_events: [],
      default_permissions: {
        metadata: 'read',
        contents: 'write',
        pull_requests: 'write',
        checks: 'read',
        statuses: 'read',
        actions: 'read',
      },
    };
  }

  @Public()
  @Get()
  @Header('Content-Type', 'text/html; charset=utf-8')
  async start(@Res({ passthrough: true }) res: Response): Promise<string> {
    this.assertEnabled();
    const existing = await this.store.get();
    if (existing) {
      return `<!doctype html><meta charset="utf-8"><title>Poof setup</title>
<p>A GitHub App is already configured: <a href="${escapeAttr(existing.html_url)}">${escapeAttr(existing.slug)}</a>.</p>
<p><a href="${escapeAttr(existing.html_url)}/installations/new">Install it on more repositories</a> · <a href="${escapeAttr(this.config.shellOrigin)}">Back to Poof</a></p>`;
    }
    const state = issueState(res, STATE_COOKIE, this.config.secureCookies);
    const action = `https://github.com/settings/apps/new?state=${encodeURIComponent(state)}`;
    return `<!doctype html><meta charset="utf-8"><title>Poof setup</title>
<p>Redirecting to GitHub to create your private Poof GitHub App…</p>
<form id="f" method="post" action="${escapeAttr(action)}">
  <input type="hidden" name="manifest" value="${escapeAttr(JSON.stringify(this.manifest()))}">
  <noscript><button>Continue to GitHub</button></noscript>
</form>
<script>document.getElementById('f').submit()</script>`;
  }

  @Public()
  @Get('callback')
  async callback(
    @Req() req: Request,
    @Res() res: Response,
    @Query('code') code?: string,
    @Query('state') state?: string,
  ): Promise<void> {
    this.assertEnabled();
    // Never replace an existing app: the routes are public, so a stranger could otherwise run
    // GitHub's manifest flow with their own app and point it at this callback.
    if (await this.store.get()) {
      res.status(409).send('A GitHub App is already configured. Remove ~/.poof/github-app.json locally to start over.');
      return;
    }
    if (!code || !checkState(req, res, STATE_COOKIE, state)) {
      res.status(400).send('Invalid or expired setup state. Start again at /setup/github-app.');
      return;
    }
    const creds = await this.github.convertManifest(code);
    await this.store.save(creds);
    // Next: install the app on the repositories Poof should manage.
    res.redirect(`${creds.html_url}/installations/new`);
  }

  private assertEnabled(): void {
    if (!this.config.setupEnabled) throw new NotFoundException();
  }
}

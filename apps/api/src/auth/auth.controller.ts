import { Controller, ForbiddenException, Get, HttpCode, Inject, Post, Query, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { CONFIG, type PoofConfig } from '../config/config.js';
import { GitHubService } from '../github/github.service.js';
import { checkState, issueState } from './oauth-state.js';
import type { AuthedRequest } from './owner.guard.js';
import { Public } from './public.decorator.js';
import { SESSION_COOKIE, SESSION_TTL_MS, SessionService } from './session.service.js';

const STATE_COOKIE = '__poof_oauth_state';

@Controller('auth')
export class AuthController {
  constructor(
    @Inject(CONFIG) private readonly config: PoofConfig,
    private readonly github: GitHubService,
    private readonly sessions: SessionService,
  ) {}

  private get callbackUrl(): string {
    return `${this.config.apiOrigin}/auth/github/callback`;
  }

  @Public()
  @Get('github/login')
  async login(@Res() res: Response): Promise<void> {
    const state = issueState(res, STATE_COOKIE, this.config.secureCookies);
    res.redirect(await this.github.authorizeUrl(this.callbackUrl, state));
  }

  @Public()
  @Get('github/callback')
  async callback(
    @Req() req: Request,
    @Res() res: Response,
    @Query('code') code?: string,
    @Query('state') state?: string,
  ): Promise<void> {
    if (!code || !checkState(req, res, STATE_COOKIE, state)) {
      res.redirect(`${this.config.shellOrigin}/?error=state`);
      return;
    }
    const user = await this.github.userFromOAuthCode(code, this.callbackUrl);
    if (user.id !== this.config.ownerGithubId) {
      // Single-user POC (D1): only the owner may log in, matched by GitHub's permanent user id
      // (a login can be renamed and then registered by someone else).
      res.redirect(`${this.config.shellOrigin}/?error=not_owner`);
      return;
    }
    const token = await this.sessions.create({ githubUserId: user.id, githubLogin: user.login });
    res.cookie(SESSION_COOKIE, token, {
      httpOnly: true,
      sameSite: 'lax',
      secure: this.config.secureCookies,
      maxAge: SESSION_TTL_MS,
      path: '/',
    });
    res.redirect(this.config.shellOrigin);
  }

  @Get('me')
  me(@Req() req: AuthedRequest) {
    if (!req.owner) throw new ForbiddenException();
    return { login: req.owner.githubLogin, avatarUrl: `https://github.com/${req.owner.githubLogin}.png?size=80` };
  }

  @Public()
  @Post('logout')
  @HttpCode(204)
  async logout(@Req() req: Request, @Res({ passthrough: true }) res: Response): Promise<void> {
    await this.sessions.destroy(req.cookies?.[SESSION_COOKIE]);
    res.clearCookie(SESSION_COOKIE, { path: '/' });
  }
}

import { CanActivate, ExecutionContext, Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { CONFIG, type PoofConfig } from '../config/config.js';
import { IS_PUBLIC } from './public.decorator.js';
import { SESSION_COOKIE, SessionService, type OwnerSession } from './session.service.js';

export type AuthedRequest = Request & { owner?: OwnerSession };

/** Global guard: every route needs the owner's session unless marked @Public(). */
@Injectable()
export class OwnerGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly sessions: SessionService,
    @Inject(CONFIG) private readonly config: PoofConfig,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, [ctx.getHandler(), ctx.getClass()]);
    if (isPublic) return true;
    const req = ctx.switchToHttp().getRequest<AuthedRequest>();
    const owner = await this.sessions.resolve(req.cookies?.[SESSION_COOKIE]);
    // Also rejects sessions created for another GitHub account (e.g. before the id was pinned).
    if (!owner || owner.githubUserId !== this.config.ownerGithubId) throw new UnauthorizedException('Log in with GitHub first');
    req.owner = owner;
    return true;
  }
}

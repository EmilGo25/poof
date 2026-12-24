import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { IS_PUBLIC } from './public.decorator.js';
import { SESSION_COOKIE, SessionService, type OwnerSession } from './session.service.js';

export type AuthedRequest = Request & { owner?: OwnerSession };

/** Global guard: every route needs the owner's session unless marked @Public(). */
@Injectable()
export class OwnerGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly sessions: SessionService,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, [ctx.getHandler(), ctx.getClass()]);
    if (isPublic) return true;
    const req = ctx.switchToHttp().getRequest<AuthedRequest>();
    const owner = await this.sessions.resolve(req.cookies?.[SESSION_COOKIE]);
    if (!owner) throw new UnauthorizedException('Log in with GitHub first');
    req.owner = owner;
    return true;
  }
}

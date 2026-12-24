import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { Request, Response } from 'express';

/** CSRF protection for OAuth-style redirects: a random state echoed via a short-lived cookie. */
export function issueState(res: Response, cookie: string, secure: boolean): string {
  const state = randomBytes(16).toString('base64url');
  res.cookie(cookie, state, { httpOnly: true, sameSite: 'lax', secure, maxAge: 10 * 60_000, path: '/' });
  return state;
}

export function checkState(req: Request, res: Response, cookie: string, received: unknown): boolean {
  const expected: unknown = req.cookies?.[cookie];
  res.clearCookie(cookie, { path: '/' });
  if (typeof expected !== 'string' || typeof received !== 'string') return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(received);
  return a.length === b.length && timingSafeEqual(a, b);
}

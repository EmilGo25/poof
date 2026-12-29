import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';

const storage = new AsyncLocalStorage<{ requestId: string }>();

/** The request being handled; also set in background work that a request started. */
export const currentRequestId = (): string | undefined => storage.getStore()?.requestId;

/** Gives each request an id: in every log line it causes, and in the X-Request-Id response header. */
export function requestContext(_req: Request, res: Response, next: NextFunction): void {
  const requestId = randomUUID();
  res.setHeader('X-Request-Id', requestId);
  storage.run({ requestId }, next);
}

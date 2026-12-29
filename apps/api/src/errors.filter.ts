import { ArgumentsHost, Catch, ExceptionFilter, HttpException, Logger } from '@nestjs/common';
import type { Request, Response } from 'express';
import { ZodError } from 'zod';
import { GitHubError } from './github/github.service.js';

/** Maps validation and upstream errors to clean JSON responses, and logs every 5xx (D38). */
@Catch()
export class ErrorsFilter implements ExceptionFilter {
  private readonly log = new Logger('Errors');

  catch(err: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const res = http.getResponse<Response>();
    const failed = (status: number) => this.log.error({ err, status, ...requestFields(http.getRequest<Request>()) });
    if (err instanceof HttpException) {
      if (err.getStatus() >= 500) failed(err.getStatus());
      res.status(err.getStatus()).json(err.getResponse());
    } else if (err instanceof ZodError) {
      res.status(400).json({ statusCode: 400, message: 'Invalid request', issues: err.issues });
    } else if (err instanceof GitHubError) {
      failed(502);
      res.status(502).json({ statusCode: 502, message: err.message });
    } else {
      failed(500);
      res.status(500).json({ statusCode: 500, message: (err as Error)?.message ?? 'Internal error' });
    }
  }
}

/** Which endpoint failed, for whom. The route pattern, not the URL: URLs hold ids and OAuth codes. */
function requestFields(req: Request) {
  const route = (req.route as { path?: string } | undefined)?.path;
  const { slug, id } = req.params ?? {};
  return {
    method: req.method,
    route: route ?? 'unmatched',
    ...(slug ? { project: slug } : {}),
    ...(id && route && /^\/(publish-)?runs\//.test(route) ? { runId: id } : {}),
  };
}

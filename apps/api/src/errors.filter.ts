import { ArgumentsHost, Catch, ExceptionFilter, HttpException, Logger } from '@nestjs/common';
import type { Response } from 'express';
import { ZodError } from 'zod';
import { GitHubError } from './github/github.service.js';

/** Maps validation and upstream errors to clean JSON responses. */
@Catch()
export class ErrorsFilter implements ExceptionFilter {
  private readonly log = new Logger('Errors');

  catch(err: unknown, host: ArgumentsHost): void {
    const res = host.switchToHttp().getResponse<Response>();
    if (err instanceof HttpException) {
      res.status(err.getStatus()).json(err.getResponse());
    } else if (err instanceof ZodError) {
      res.status(400).json({ statusCode: 400, message: 'Invalid request', issues: err.issues });
    } else if (err instanceof GitHubError) {
      this.log.warn(err.message);
      res.status(502).json({ statusCode: 502, message: err.message });
    } else {
      this.log.error(err);
      res.status(500).json({ statusCode: 500, message: (err as Error)?.message ?? 'Internal error' });
    }
  }
}

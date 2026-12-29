import type { LoggerService } from '@nestjs/common';
import { errorFields, fingerprint, MAX_STACK } from './error-fields.js';
import { currentRequestId } from './request-context.js';

type Level = 'debug' | 'info' | 'warn' | 'error';

/**
 * One JSON object per line, for CloudWatch Logs Insights (D38). Used when hosted
 * (POOF_LOG_FORMAT=json); locally Nest's readable logger stays.
 *
 * `log.error({ message, err, runId, project })` puts every key at the top level and expands
 * `err` into errorType, fingerprint and stack. Never pass request bodies, headers or credentials.
 */
export class JsonLogger implements LoggerService {
  constructor(
    private readonly base: Record<string, unknown> = {},
    private readonly write: (line: string) => void = (line) => void process.stdout.write(`${line}\n`),
  ) {}

  log(message: unknown, ...rest: unknown[]) {
    this.emit('info', message, rest);
  }
  warn(message: unknown, ...rest: unknown[]) {
    this.emit('warn', message, rest);
  }
  error(message: unknown, ...rest: unknown[]) {
    this.emit('error', message, rest);
  }
  fatal(message: unknown, ...rest: unknown[]) {
    this.emit('error', message, rest);
  }
  debug(message: unknown, ...rest: unknown[]) {
    this.emit('debug', message, rest);
  }
  verbose(message: unknown, ...rest: unknown[]) {
    this.emit('debug', message, rest);
  }

  private emit(level: Level, message: unknown, rest: unknown[]) {
    // Nest passes (message, context), and for errors (message, stack, context).
    const strings = rest.filter((r): r is string => typeof r === 'string');
    const context = strings.at(-1);
    const stack = level === 'error' && strings.length > 1 ? strings[0] : undefined;
    this.write(
      JSON.stringify({
        time: new Date().toISOString(),
        level,
        ...this.base,
        context,
        requestId: currentRequestId(),
        ...(stack ? { stack: stack.slice(0, MAX_STACK) } : {}),
        ...fields(level, message),
      }),
    );
  }
}

function fields(level: Level, message: unknown): Record<string, unknown> {
  if (message instanceof Error) return { ...errorFields(message) };
  if (typeof message === 'object' && message !== null) {
    const { err, ...own } = message as Record<string, unknown>;
    const known = err === undefined ? {} : errorFields(err);
    return { ...named(level, own.message), ...known, ...own };
  }
  return { message: String(message), ...named(level, message) };
}

/** Errors logged as plain text still get something to group by. */
function named(level: Level, message: unknown): Record<string, unknown> {
  return level === 'error' ? { errorType: 'LoggedError', fingerprint: fingerprint(String(message)) } : {};
}

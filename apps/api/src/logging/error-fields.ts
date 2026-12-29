import { HttpException } from '@nestjs/common';

const MAX_MESSAGE = 1500;
// Docker splits log lines at 16 KB; a split line is no longer valid JSON.
export const MAX_STACK = 4000;

export interface ErrorFields {
  /** Stable name to group by: the class, plus a code when there is one (`GitHubError:404`). */
  errorType: string;
  /** The message without ids, numbers and quoted values, so repeats of one error group together. */
  fingerprint: string;
  message: string;
  stack?: string;
}

/** "run 12 failed" and "run 13 failed" are the same error. */
export function fingerprint(message: string): string {
  return message
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, 1)
    .join('')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '*')
    .replace(/(?<!\w)(['"`])(?:(?!\1).)*\1(?!\w)/g, '*')
    .replace(/\b(?=[a-f]*\d)[0-9a-f]{7,}\b/gi, '*')
    .replace(/\d+/g, '*')
    .slice(0, 200);
}

export function errorFields(err: unknown): ErrorFields {
  if (!(err instanceof Error)) {
    const message = (typeof err === 'string' ? err : (JSON.stringify(err) ?? String(err))).slice(0, MAX_MESSAGE);
    return { errorType: 'NonError', fingerprint: fingerprint(message), message };
  }
  const name = err.name && err.name !== 'Error' ? err.name : err.constructor.name;
  const { code, status } = err as { code?: unknown; status?: unknown };
  const detail = typeof code === 'string' ? code : typeof status === 'number' && !(err instanceof HttpException) ? status : null;
  return {
    errorType: detail === null ? name : `${name}:${detail}`,
    fingerprint: fingerprint(err.message),
    message: err.message.slice(0, MAX_MESSAGE),
    stack: err.stack?.slice(0, MAX_STACK),
  };
}

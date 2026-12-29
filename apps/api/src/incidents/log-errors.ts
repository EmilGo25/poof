import { fingerprint } from '../logging/error-fields.js';

export interface LogLine {
  ts: number;
  text: string;
}

export interface LoggedError {
  ts: number;
  errorType: string;
  fingerprint: string;
  message: string;
  /** The error's lines, stack included, and a few lines before it. Redacted. */
  excerpt: string;
}

const LINES_BEFORE = 5;
const MAX_LINES = 60;
const MAX_EXCERPT = 6000;
const MAX_MESSAGE = 500;
/** Docker sends every line as its own event; lines of one stack trace arrive together. */
const SAME_ERROR_MS = 2000;

// oxlint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;]*m/g;
const TYPE = /\b((?:[A-Z][\w$]*)?(?:Error|Exception))\b/;
const TRACEBACK = /^Traceback \(most recent call last\)/;
/** An error name with a colon, Next.js's ⨯, or an error level. Plain "error" in a sentence isn't enough. */
const STARTS_ERROR = [/\b(?:[A-Z][\w$]*)?(?:Error|Exception)(?: \[\w+\])?:/, /^\s?⨯/, /\berror:/i, /^panic:/, /(?:^|[\s[|])(?:ERROR|FATAL|CRITICAL|PANIC)(?:[\s\]|:]|$)/];

/**
 * The errors in one container's log lines, in order. Projects log in their own formats, so this
 * reads JSON lines with a level (pino, winston, Poof's own) and plain text with stack traces.
 */
export function findErrors(lines: LogLine[]): LoggedError[] {
  // Postgres can't store NUL characters.
  const clean = lines.map((l) => ({ ts: l.ts, text: l.text.replace(ANSI, '').replaceAll('\0', '').trimEnd() }));
  const found: LoggedError[] = [];
  for (let i = 0; i < clean.length; i++) {
    const { ts, text } = clean[i];
    const before = clean.slice(Math.max(0, i - LINES_BEFORE), i).map((l) => l.text);
    const json = parseJson(text);
    if (json) {
      const e = jsonError(json);
      if (e) found.push(build(ts, e.type, e.message, [...before, text, ...(e.stack ? [e.stack] : [])]));
      continue;
    }
    if (!startsError(text)) continue;

    const own = [text];
    let headline = text;
    const traceback = TRACEBACK.test(text);
    while (i + 1 < clean.length && clean[i + 1].ts - ts <= SAME_ERROR_MS) {
      const next = clean[i + 1].text;
      // A Python traceback ends with the error itself, not indented.
      const last = traceback && !/^\s/.test(next) && TYPE.test(next);
      if (!last && !continues(next)) break;
      i++;
      if (own.length < MAX_LINES) own.push(next);
      if (last) {
        headline = next;
        break;
      }
    }
    found.push(build(ts, TYPE.exec(headline)?.[1] ?? 'LoggedError', headline, [...before, ...own]));
  }
  return found;
}

const startsError = (text: string) => !/^\s{2,}/.test(text) && (TRACEBACK.test(text) || STARTS_ERROR.some((r) => r.test(text)));

const continues = (text: string) => /^\s+\S/.test(text) && !/^\s?⨯/.test(text) || /^[}\])]/.test(text) || text.startsWith('Caused by:');

function build(ts: number, type: string, headline: string, lines: string[]): LoggedError {
  const message = redact(
    headline
      .replace(/^\s?⨯\s*/, '')
      // Leading timestamps and [tags] differ between repeats of one error.
      .replace(/^(?:\[[^\]]{0,80}\]\s*|\d{4}-\d\d-\d\d[T ][\d:.,]+(?:Z|[+-]\d\d:?\d\d)?\s*)+/, '')
      .trim(),
  ).slice(0, MAX_MESSAGE);
  return {
    ts,
    errorType: /^[\w.$:-]{1,80}$/.test(type) ? type : 'LoggedError',
    fingerprint: fingerprint(message),
    message: message || '(no message)',
    excerpt: redact(lines.join('\n')).slice(0, MAX_EXCERPT),
  };
}

function parseJson(text: string): Record<string, unknown> | null {
  if (!text.startsWith('{') || !text.endsWith('}')) return null;
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function jsonError(o: Record<string, unknown>): { type: string; message: string; stack?: string } | null {
  const level = o.level ?? o.severity ?? o.levelname;
  const isError = typeof level === 'number' ? level >= 50 : /^(error|err|fatal|critical|crit|alert|emerg(ency)?|panic)$/i.test(str(level) ?? '');
  if (!isError) return null;
  const nested = [o.err, o.error, o.exception].find((e) => typeof e === 'object' && e !== null) as Record<string, unknown> | undefined;
  const message = str(nested?.message) ?? str(o.message) ?? str(o.msg) ?? str(o.error) ?? str(o.err) ?? '';
  const stack = str(nested?.stack) ?? str(o.stack);
  const type = str(o.errorType) ?? str(nested?.type) ?? str(nested?.name) ?? TYPE.exec(stack ?? message)?.[1] ?? 'LoggedError';
  return { type, message, stack };
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);

/** Best effort: apps shouldn't log secrets, but the excerpt goes to the database and the agent. */
export function redact(text: string): string {
  return text
    .replace(/\b(?:sk|pk|rk)[-_][\w-]{16,}/g, '[redacted]')
    .replace(/\b(?:gh[a-z]_\w{20,}|github_pat_\w{20,}|(?:AKIA|ASIA)[A-Z0-9]{16}|xox[a-z]-[\w-]{10,})/g, '[redacted]')
    .replace(/\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]*/g, '[redacted]')
    .replace(/\b(Bearer|Basic)\s+[\w.~+/=-]{8,}/gi, '$1 [redacted]')
    .replace(/(\w+:\/\/[^\s:/@]+:)[^\s@]+@/g, '$1[redacted]@')
    .replace(/((?:password|passwd|secret|token|api[-_]?key|authorization|cookie)["']?\s*[:=]\s*["']?)(?!\[redacted\]|Bearer |Basic )[^\s"',;}]{4,}/gi, '$1[redacted]')
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]*\w/g, '[email]');
}

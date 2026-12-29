/**
 * The Log check stage (D39): does the app log the failures the owner needs to hear about? The
 * proposal agent reviews the code, adds missing logging in its PR and ends its summary with a
 * report in a fixed format (see PROPOSAL_PROMPT). This reads that report. It's the agent's own
 * review, so it informs the approval and never blocks it.
 */
export const LOG_REPORT_HEADING = 'Error logging';

export type LogCheckStatus = 'ok' | 'added' | 'missing';
export type LogCheckSeverity = 'critical' | 'high';

export interface LogCheckItem {
  status: LogCheckStatus;
  severity: LogCheckSeverity;
  text: string;
}

export interface LogCheck {
  /** False when the agent's summary has no readable report. */
  reported: boolean;
  items: LogCheckItem[];
  /** The owner should look before approving: something isn't logged, or nothing was reported. */
  warn: boolean;
}

const MAX_ITEMS = 50;
const ITEM = /^\s*[-*]\s*\[(ok|added|missing)\]\s*(critical|high)\s*:\s*(\S.*)$/i;

export function parseLogCheck(summary: string | null | undefined): LogCheck {
  const lines = (summary ?? '').split(/\r?\n/);
  const heading = new RegExp(`^#{1,6}\\s*${LOG_REPORT_HEADING}\\s*:?\\s*$`, 'i');
  const start = lines.findIndex((l) => heading.test(l));
  const rest = start < 0 ? [] : lines.slice(start + 1);
  const end = rest.findIndex((l) => /^#{1,6}\s/.test(l));
  const items = (end < 0 ? rest : rest.slice(0, end)).flatMap((l): LogCheckItem[] => {
    const m = ITEM.exec(l);
    if (!m) return [];
    return [
      {
        status: m[1].toLowerCase() as LogCheckStatus,
        severity: m[2].toLowerCase() as LogCheckSeverity,
        text: m[3].trim().slice(0, 300),
      },
    ];
  });
  // Gaps first, so the limit never hides one.
  const order: LogCheckStatus[] = ['missing', 'added', 'ok'];
  items.sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status));
  return {
    reported: items.length > 0,
    items: items.slice(0, MAX_ITEMS),
    warn: items.length === 0 || items[0].status === 'missing',
  };
}

export function describeLogCheck(c: LogCheck): string {
  if (!c.reported) return 'warning: the agent reported nothing about error logging';
  const n = (s: LogCheckStatus) => c.items.filter((i) => i.status === s).length;
  const parts = [
    n('missing') ? `warning: ${n('missing')} not logged` : '',
    n('added') ? `${n('added')} added` : '',
    n('ok') ? `${n('ok')} already logged` : '',
  ];
  return parts.filter(Boolean).join(', ');
}

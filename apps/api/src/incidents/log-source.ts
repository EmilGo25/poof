import { CloudWatchLogsClient, FilterLogEventsCommand } from '@aws-sdk/client-cloudwatch-logs';
import { Inject, Injectable } from '@nestjs/common';
import { lambdaLogGroupName, projectLogGroupName } from '@poof/manifest/aws-names';
import { CONFIG, type PoofConfig } from '../config/config.js';

export interface ProjectLogEvent {
  /** `<project>/<env>/<app|db|health>`, or `caddy` */
  stream: string;
  ts: number;
  text: string;
}

/** Reads the published projects' log group (D38). Behind an interface so tests need no AWS. */
export interface ProjectLogs {
  /**
   * Every line in [from, to), oldest first per stream: the projects host's, and the prod logs of
   * the projects in `onLambda` (D43). `truncated` when there were more than one read allows.
   */
  read(from: Date, to: Date, onLambda: string[]): Promise<{ events: ProjectLogEvent[]; truncated: boolean }>;
}

export const PROJECT_LOGS = Symbol('PROJECT_LOGS');

const MAX_PAGES = 50;

@Injectable()
export class CloudWatchProjectLogs implements ProjectLogs {
  private readonly client: CloudWatchLogsClient;
  private readonly group: string;
  private readonly stage: string;

  constructor(@Inject(CONFIG) config: PoofConfig) {
    this.client = new CloudWatchLogsClient({ region: config.awsRegion });
    this.group = projectLogGroupName(config.stage);
    this.stage = config.stage;
  }

  async read(from: Date, to: Date, onLambda: string[]) {
    const host = await this.readGroup(this.group, from, to);
    const events = host.events;
    let truncated = host.truncated;
    for (const project of onLambda) {
      // The group goes with the project's stack, a few minutes before an unpublish is recorded.
      const r = await this.readGroup(lambdaLogGroupName(this.stage, project, 'prod'), from, to).catch((e: Error) => {
        if (e.name !== 'ResourceNotFoundException') throw e;
        return { events: [], truncated: false };
      });
      for (const e of r.events) events.push(...lambdaLines(e).map((l) => ({ ...l, stream: `${project}/prod/app` })));
      truncated ||= r.truncated;
    }
    return { events, truncated };
  }

  // No filter pattern: a stack trace is many events, and only its first line names the error.
  private async readGroup(logGroupName: string, from: Date, to: Date) {
    const events: ProjectLogEvent[] = [];
    let nextToken: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const r = await this.client.send(
        new FilterLogEventsCommand({ logGroupName, startTime: from.getTime(), endTime: to.getTime() - 1, nextToken }),
      );
      for (const e of r.events ?? []) events.push({ stream: e.logStreamName ?? '', ts: e.timestamp ?? 0, text: e.message ?? '' });
      nextToken = r.nextToken;
      if (!nextToken) return { events, truncated: false };
    }
    return { events, truncated: true };
  }
}

/**
 * What the app printed, from Lambda's JSON record around it, one event per line as Docker does, so
 * an error looks the same on both runtimes. Lambda's own records are dropped, except a failed start.
 */
export function lambdaLines({ ts, text }: Pick<ProjectLogEvent, 'ts' | 'text'>): Array<{ ts: number; text: string }> {
  let o: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('not a record');
    o = parsed as Record<string, unknown>;
  } catch {
    return text.split('\n').map((t) => ({ ts, text: t }));
  }
  if (typeof o.type === 'string' && o.type.startsWith('platform.')) {
    const record = (o.record ?? {}) as Record<string, unknown>;
    if (o.type !== 'platform.initReport' || record.status !== 'failure') return [];
    const why = typeof record.errorType === 'string' ? record.errorType : 'unknown reason';
    return [{ ts, text: JSON.stringify({ level: 'error', errorType: 'StartFailed', message: `the app failed to start on Lambda: ${why}` }) }];
  }
  if (typeof o.message === 'string') return o.message.split('\n').map((t) => ({ ts, text: t }));
  // console.error(err): the record holds the error's fields, not a text.
  return [{ ts, text }];
}

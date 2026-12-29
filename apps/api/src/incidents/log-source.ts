import { CloudWatchLogsClient, FilterLogEventsCommand } from '@aws-sdk/client-cloudwatch-logs';
import { Inject, Injectable } from '@nestjs/common';
import { projectLogGroupName } from '@poof/manifest/aws-names';
import { CONFIG, type PoofConfig } from '../config/config.js';

export interface ProjectLogEvent {
  /** `<project>/<env>/<app|db|health>`, or `caddy` */
  stream: string;
  ts: number;
  text: string;
}

/** Reads the published projects' log group (D38). Behind an interface so tests need no AWS. */
export interface ProjectLogs {
  /** Every line in [from, to), oldest first. `truncated` when there were more than one read allows. */
  read(from: Date, to: Date): Promise<{ events: ProjectLogEvent[]; truncated: boolean }>;
}

export const PROJECT_LOGS = Symbol('PROJECT_LOGS');

const MAX_PAGES = 50;

@Injectable()
export class CloudWatchProjectLogs implements ProjectLogs {
  private readonly client: CloudWatchLogsClient;
  private readonly group: string;

  constructor(@Inject(CONFIG) config: PoofConfig) {
    this.client = new CloudWatchLogsClient({ region: config.awsRegion });
    this.group = projectLogGroupName(config.stage);
  }

  // No filter pattern: a stack trace is many events, and only its first line names the error.
  async read(from: Date, to: Date) {
    const events: ProjectLogEvent[] = [];
    let nextToken: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const r = await this.client.send(
        new FilterLogEventsCommand({ logGroupName: this.group, startTime: from.getTime(), endTime: to.getTime() - 1, nextToken }),
      );
      for (const e of r.events ?? []) events.push({ stream: e.logStreamName ?? '', ts: e.timestamp ?? 0, text: e.message ?? '' });
      nextToken = r.nextToken;
      if (!nextToken) return { events, truncated: false };
    }
    return { events, truncated: true };
  }
}

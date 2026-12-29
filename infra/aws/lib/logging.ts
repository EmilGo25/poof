import { Duration, RemovalPolicy } from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as logs from 'aws-cdk-lib/aws-logs';
import type { Construct } from 'constructs';

/** Container logs of a host, kept 30 days (D38). The host may add to it, never read or delete. */
export function containerLogGroup(scope: Construct, logGroupName: string, ephemeral: boolean): logs.LogGroup {
  return new logs.LogGroup(scope, 'ContainerLogs', {
    logGroupName,
    retention: logs.RetentionDays.ONE_MONTH,
    removalPolicy: ephemeral ? RemovalPolicy.DESTROY : RemovalPolicy.RETAIN,
  });
}

const API_ERRORS = 'filter service = "api" and level = "error"';

/** "What breaks most?" over Poof's own API, and the raw error lines of published projects. */
export function errorsDashboard(scope: Construct, props: { stage: string; hostLogs: string; projectLogs?: string }): cloudwatch.Dashboard {
  const table = (title: string, logGroup: string, queryLines: string[], height = 8) =>
    new cloudwatch.LogQueryWidget({ title, logGroupNames: [logGroup], queryLines, width: 24, height, view: cloudwatch.LogQueryVisualizationType.TABLE });
  const dashboard = new cloudwatch.Dashboard(scope, 'ErrorsDashboard', {
    dashboardName: `poof-${props.stage}-errors`,
    defaultInterval: Duration.days(30),
  });
  dashboard.addWidgets(
    table('Poof: top errors', props.hostLogs, [
      API_ERRORS,
      'stats count(*) as times, min(@timestamp) as firstSeen, max(@timestamp) as lastSeen, latest(message) as example by errorType, route, stage, fingerprint',
      'sort times desc',
      'limit 20',
    ]),
  );
  dashboard.addWidgets(
    table('Poof: latest errors', props.hostLogs, [
      `fields @timestamp, errorType, message, route, stage, project, runId, requestId, release | ${API_ERRORS}`,
      'sort @timestamp desc',
      'limit 50',
    ]),
  );
  if (props.projectLogs) {
    // Each project logs in its own format, so this can only look for the words.
    dashboard.addWidgets(
      table('Published projects: latest lines that look like errors', props.projectLogs, [
        'fields @timestamp, @logStream, @message',
        'filter @message like /(?i)(error|exception|fatal|panic)/',
        'sort @timestamp desc',
        'limit 50',
      ]),
    );
  }
  return dashboard;
}

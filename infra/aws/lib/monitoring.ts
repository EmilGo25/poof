import { Duration } from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as cwActions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as sns from 'aws-cdk-lib/aws-sns';
import { Construct } from 'constructs';
import { errorsDashboard } from './logging.js';

export interface PoofMonitoringProps {
  stage: 'dev' | 'prod';
  factoryRuntime?: { arn: string; id: string };
  host?: { instanceId: string; url: string; logGroup: logs.ILogGroup };
  /** Name of the published projects' log group, when the projects platform exists (D37). */
  projectLogs?: string;
}

const NAMESPACE = 'Poof';

/**
 * Alarms and self-healing (D36). Every alarm notifies the `poof-alerts-<stage>` SNS topic; the
 * owner's email is subscribed to it out of band (scripts/subscribe-alerts.sh), never in the repo.
 *   - host: reboot on instance status-check failure, recover on system status-check failure
 *   - site: an outside-in health check of https://<CloudFront>/api/health every 5 minutes
 *   - factory: AgentCore runtime system errors, errors and throttles
 *   - API errors: any error line from the API, and the errors dashboard (D38)
 *   - logs: 30-day retention on the runtime's log groups (AgentCore creates them, never expiring)
 */
export class PoofMonitoring extends Construct {
  readonly topic: sns.Topic;

  constructor(scope: Construct, id: string, props: PoofMonitoringProps) {
    super(scope, id);
    const { stage } = props;
    this.topic = new sns.Topic(this, 'Alerts', { topicName: `poof-alerts-${stage}`, displayName: `Poof ${stage} alerts` });
    const notify = new cwActions.SnsAction(this.topic);
    const alarm = (_name: string, a: cloudwatch.Alarm, ...extra: cloudwatch.IAlarmAction[]) => {
      a.addAlarmAction(notify, ...extra);
      a.addOkAction(notify);
      return a;
    };

    if (props.host) {
      const { instanceId } = props.host;
      const ec2Metric = (metricName: string) =>
        new cloudwatch.Metric({
          namespace: 'AWS/EC2',
          metricName,
          dimensionsMap: { InstanceId: instanceId },
          statistic: 'Maximum',
          period: Duration.minutes(1),
        });
      // OS hung / unreachable: reboot. Hardware problem: EC2 recovers onto healthy hardware.
      alarm(
        'HostInstanceCheck',
        new cloudwatch.Alarm(this, 'HostInstanceCheck', {
          alarmName: `poof-${stage}-host-instance-check`,
          alarmDescription: 'Poof host failed its instance status check; rebooting it',
          metric: ec2Metric('StatusCheckFailed_Instance'),
          threshold: 1,
          evaluationPeriods: 3,
          comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        }),
        new cwActions.Ec2Action(cwActions.Ec2InstanceAction.REBOOT),
      );
      alarm(
        'HostSystemCheck',
        new cloudwatch.Alarm(this, 'HostSystemCheck', {
          alarmName: `poof-${stage}-host-system-check`,
          alarmDescription: 'Poof host failed its system status check (AWS hardware); recovering it',
          metric: ec2Metric('StatusCheckFailed_System'),
          threshold: 1,
          evaluationPeriods: 2,
          comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        }),
        new cwActions.Ec2Action(cwActions.Ec2InstanceAction.RECOVER),
      );

      // Outside-in check through CloudFront: catches a hung API, Caddy, Postgres or CloudFront.
      const check = new lambda.Function(this, 'SiteCheck', {
        description: 'Poof: GET /api/health through CloudFront, publish Poof/SiteHealthy',
        runtime: lambda.Runtime.NODEJS_24_X,
        handler: 'index.handler',
        architecture: lambda.Architecture.ARM_64,
        memorySize: 128,
        timeout: Duration.seconds(20),
        environment: { URL: `${props.host.url}/api/health`, STAGE: stage },
        logGroup: new logs.LogGroup(this, 'SiteCheckLogs', { retention: logs.RetentionDays.ONE_MONTH }),
        code: lambda.Code.fromInline(`
const { CloudWatchClient, PutMetricDataCommand } = require('@aws-sdk/client-cloudwatch');
const cw = new CloudWatchClient({});
exports.handler = async () => {
  let healthy = 0, detail = '';
  try {
    const res = await fetch(process.env.URL, { signal: AbortSignal.timeout(10000) });
    const body = await res.json().catch(() => ({}));
    healthy = res.ok && body.ok === true ? 1 : 0;
    detail = res.status + ' ' + JSON.stringify(body).slice(0, 200);
  } catch (e) { detail = String(e); }
  console.log(JSON.stringify({ healthy, detail }));
  await cw.send(new PutMetricDataCommand({ Namespace: '${NAMESPACE}', MetricData: [
    { MetricName: 'SiteHealthy', Dimensions: [{ Name: 'Stage', Value: process.env.STAGE }], Value: healthy, Unit: 'Count' },
  ]}));
};`),
      });
      check.addToRolePolicy(
        new iam.PolicyStatement({
          actions: ['cloudwatch:PutMetricData'],
          resources: ['*'], // PutMetricData has no resource-level permissions; scoped by namespace
          conditions: { StringEquals: { 'cloudwatch:namespace': NAMESPACE } },
        }),
      );
      new events.Rule(this, 'SiteCheckSchedule', {
        description: 'Poof site health check every 5 minutes',
        schedule: events.Schedule.rate(Duration.minutes(5)),
        targets: [new targets.LambdaFunction(check, { retryAttempts: 0 })],
      });
      alarm(
        'SiteDown',
        new cloudwatch.Alarm(this, 'SiteDown', {
          alarmName: `poof-${stage}-site-down`,
          alarmDescription: `Poof ${props.host.url}/api/health failed twice in a row (or the check stopped reporting)`,
          metric: new cloudwatch.Metric({
            namespace: NAMESPACE,
            metricName: 'SiteHealthy',
            dimensionsMap: { Stage: stage },
            statistic: 'Minimum',
            period: Duration.minutes(5),
          }),
          threshold: 1,
          evaluationPeriods: 2,
          comparisonOperator: cloudwatch.ComparisonOperator.LESS_THAN_THRESHOLD,
          treatMissingData: cloudwatch.TreatMissingData.BREACHING,
        }),
      );
    }

    if (props.host) {
      const { logGroup } = props.host;
      // Only the API: Caddy also writes level=error, for every request it can't pass on during a deploy.
      const apiErrors = new logs.MetricFilter(this, 'ApiErrorLines', {
        logGroup,
        filterPattern: logs.FilterPattern.literal('{ $.service = "api" && $.level = "error" }'),
        metricNamespace: NAMESPACE,
        metricName: `ApiErrors-${stage}`,
        metricValue: '1',
      });
      alarm(
        'ApiErrors',
        new cloudwatch.Alarm(this, 'ApiErrors', {
          alarmName: `poof-${stage}-api-errors`,
          alarmDescription: `Poof's API logged an error; see the poof-${stage}-errors dashboard`,
          metric: apiErrors.metric({ statistic: 'Sum', period: Duration.minutes(5) }),
          threshold: 1,
          evaluationPeriods: 1,
          comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
          treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        }),
      );
      errorsDashboard(this, { stage, hostLogs: logGroup.logGroupName, projectLogs: props.projectLogs });
    }

    if (props.factoryRuntime) {
      const { arn, id: runtimeId } = props.factoryRuntime;
      const runtimeMetric = (metricName: string) =>
        new cloudwatch.Metric({
          namespace: 'AWS/Bedrock-AgentCore',
          metricName,
          dimensionsMap: { Resource: arn, Operation: 'InvokeAgentRuntime', Name: `poof_factory_${stage}::live` },
          statistic: 'Sum',
          period: Duration.minutes(5),
        });
      for (const [metricName, what] of [
        ['SystemErrors', 'AgentCore system errors'],
        ['Errors', 'errors'],
        ['Throttles', 'throttled invocations'],
      ] as const) {
        alarm(
          `Factory${metricName}`,
          new cloudwatch.Alarm(this, `Factory${metricName}`, {
            alarmName: `poof-${stage}-factory-${metricName.toLowerCase()}`,
            alarmDescription: `Poof factory runtime: ${what}`,
            metric: runtimeMetric(metricName),
            threshold: 1,
            evaluationPeriods: 1,
            comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
            treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
          }),
        );
      }
      // AgentCore creates one log group per endpoint, set to never expire.
      for (const endpoint of ['live', 'DEFAULT']) {
        new logs.LogRetention(this, `RuntimeLogs-${endpoint}`, {
          logGroupName: `/aws/bedrock-agentcore/runtimes/${runtimeId}-${endpoint}`,
          retention: logs.RetentionDays.ONE_MONTH,
        });
      }
    }

  }
}

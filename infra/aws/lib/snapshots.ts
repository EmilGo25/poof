import { Duration, Stack } from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as cwActions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as dlm from 'aws-cdk-lib/aws-dlm';
import * as iam from 'aws-cdk-lib/aws-iam';
import type * as sns from 'aws-cdk-lib/aws-sns';
import { Construct } from 'constructs';
import { SNAPSHOT_TAG } from '../../projects/lib/names.js';

export interface HostSnapshotsProps {
  stage: 'dev' | 'prod';
  alerts: sns.ITopic;
  /** Snapshots kept per instance: 48 hourly = 2 days. */
  retain?: number;
}

/**
 * Hourly EBS snapshots of every instance tagged poof:snapshots=hourly (Poof's host and the
 * projects host), through Data Lifecycle Manager. Snapshots live outside the instances, so a
 * lost server or disk costs at most an hour of data. Daily pg_dumps in S3 remain the second line.
 * Alarms: a failed snapshot, or none completed in 3 hours (policy disabled or stuck).
 */
export class HostSnapshots extends Construct {
  readonly policy: dlm.CfnLifecyclePolicy;

  constructor(scope: Construct, id: string, props: HostSnapshotsProps) {
    super(scope, id);
    const { stage } = props;
    const retain = props.retain ?? 48;

    const role = new iam.Role(this, 'Role', {
      roleName: `poof-snapshots-${stage}`,
      assumedBy: new iam.ServicePrincipal('dlm.amazonaws.com', {
        conditions: { StringEquals: { 'aws:SourceAccount': Stack.of(this).account } },
      }),
      managedPolicies: [iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSDataLifecycleManagerServiceRole')],
    });

    this.policy = new dlm.CfnLifecyclePolicy(this, 'Policy', {
      // DLM allows only [0-9A-Za-z _-] here (max 500): no colons or commas. stage is 'dev' | 'prod'
      // and retain a number, so the interpolations can't add other characters.
      description: `Poof ${stage} hourly host snapshots - kept ${retain}`,
      state: 'ENABLED',
      executionRoleArn: role.roleArn,
      policyDetails: {
        policyType: 'EBS_SNAPSHOT_MANAGEMENT',
        // INSTANCE: one multi-volume, crash-consistent snapshot set per instance.
        resourceTypes: ['INSTANCE'],
        targetTags: [{ key: SNAPSHOT_TAG.key, value: SNAPSHOT_TAG.value }],
        schedules: [
          {
            name: 'hourly',
            createRule: { interval: 1, intervalUnit: 'HOURS' },
            retainRule: { count: retain },
            copyTags: true,
            tagsToAdd: [{ key: 'poof:snapshot', value: 'hourly' }],
          },
        ],
        parameters: { excludeBootVolume: false },
      },
      tags: [{ key: 'project', value: 'poof' }],
    });

    const metric = (metricName: string, period: Duration) =>
      new cloudwatch.Metric({
        namespace: 'AWS/EBS',
        metricName,
        dimensionsMap: { DLMPolicyId: this.policy.attrPolicyId },
        statistic: 'Sum',
        period,
      });
    const notify = new cwActions.SnsAction(props.alerts);

    const failed = new cloudwatch.Alarm(this, 'SnapshotFailed', {
      alarmName: `poof-${stage}-snapshot-failed`,
      alarmDescription: 'A host snapshot failed (Data Lifecycle Manager). Check the policy and the instances.',
      metric: metric('SnapshotsCreateFailed', Duration.hours(1)),
      threshold: 1,
      evaluationPeriods: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    const stalled = new cloudwatch.Alarm(this, 'SnapshotsStalled', {
      alarmName: `poof-${stage}-snapshots-stalled`,
      alarmDescription: 'No host snapshot completed in 3 hours: the policy may be disabled or stuck.',
      metric: metric('SnapshotsCreateCompleted', Duration.hours(3)),
      threshold: 1,
      evaluationPeriods: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.LESS_THAN_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.BREACHING,
    });
    for (const a of [failed, stalled]) {
      a.addAlarmAction(notify);
      a.addOkAction(notify);
    }
  }
}

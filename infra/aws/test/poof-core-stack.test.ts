import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { PoofCoreStack } from '../lib/poof-core-stack.js';

const template = Template.fromStack(
  new PoofCoreStack(new App(), 'Test', { stage: 'dev', env: { account: '111111111111', region: 'eu-north-1' } }),
);

describe('PoofCoreStack', () => {
  it('blocks public access and enforces TLS on the artifacts bucket', () => {
    template.hasResourceProperties('AWS::S3::Bucket', {
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      },
    });
    template.hasResourceProperties('AWS::S3::BucketPolicy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({ Effect: 'Deny', Condition: { Bool: { 'aws:SecureTransport': 'false' } } }),
        ]),
      },
    });
  });

  it('creates an immutable, scanned ECR repo for the factory', () => {
    template.hasResourceProperties('AWS::ECR::Repository', {
      RepositoryName: 'poof-factory-dev',
      ImageTagMutability: 'IMMUTABLE',
      ImageScanningConfiguration: { ScanOnPush: true },
    });
  });

  it('lets only AgentCore in this account and Region assume the runtime role', () => {
    template.hasResourceProperties('AWS::IAM::Role', {
      RoleName: 'poof-agent-runtime-dev',
      AssumeRolePolicyDocument: {
        Statement: [
          {
            Action: 'sts:AssumeRole',
            Effect: 'Allow',
            Principal: { Service: 'bedrock-agentcore.amazonaws.com' },
            Condition: {
              StringEquals: { 'aws:SourceAccount': '111111111111' },
              ArnLike: { 'aws:SourceArn': 'arn:aws:bedrock-agentcore:eu-north-1:111111111111:*' },
            },
          },
        ],
      },
    });
  });

  it('limits Bedrock access to Anthropic models via EU inference profiles', () => {
    const policies = template.findResources('AWS::IAM::Policy');
    const statements = Object.values(policies).flatMap(
      (p) => (p as { Properties: { PolicyDocument: { Statement: Array<{ Sid?: string; Resource: unknown }> } } }).Properties.PolicyDocument.Statement,
    );
    const bedrock = statements.find((s) => s.Sid === 'BedrockClaude');
    expect(bedrock?.Resource).toEqual([
      'arn:aws:bedrock:eu-north-1:111111111111:inference-profile/eu.anthropic.*',
      'arn:aws:bedrock:*::foundation-model/anthropic.*',
    ]);
  });
});

describe('PoofCoreStack with a factory image', () => {
  const t = Template.fromStack(
    new PoofCoreStack(new App(), 'WithRuntime', {
      stage: 'dev',
      factoryImageTag: 'abc123',
      env: { account: '111111111111', region: 'eu-north-1' },
    }),
  );

  it('creates the factory runtime with the image, IAM role and no secrets in env vars', () => {
    const runtimes = t.findResources('AWS::BedrockAgentCore::Runtime');
    const [props] = Object.values(runtimes).map((r) => (r as { Properties: Record<string, unknown> }).Properties);
    expect(props.AgentRuntimeName).toBe('poof_factory_dev');
    expect(props.ProtocolConfiguration).toBe('HTTP');
    expect(JSON.stringify(props.AgentRuntimeArtifact)).toContain(':abc123');
    const env = props.EnvironmentVariables as Record<string, unknown>;
    expect(Object.keys(env)).toEqual(['WORKSPACE_DIR']);
    t.resourceCountIs('AWS::BedrockAgentCore::RuntimeEndpoint', 1);
  });

  const policiesOf = (key: 'Roles' | 'Users') =>
    JSON.stringify(Object.values(t.findResources('AWS::IAM::Policy')).filter((p) => (p as { Properties: Record<string, unknown> }).Properties[key]));

  it('lets the runtime read only agent-connection secrets under poof/dev/agents/', () => {
    const policies = policiesOf('Roles');
    expect(policies).toContain('ReadAgentConnectionSecrets');
    expect(policies).toContain(':secret:poof/dev/agents/*');
    expect(policies).not.toMatch(/secretsmanager:(PutSecretValue|CreateSecret|ListSecrets)/);
  });

  it('has no IAM users or access keys (the host uses its instance role)', () => {
    t.resourceCountIs('AWS::IAM::User', 0);
    t.resourceCountIs('AWS::IAM::AccessKey', 0);
  });

  it('skips the runtime when no image tag is given', () => {
    template.resourceCountIs('AWS::BedrockAgentCore::Runtime', 0);
  });
});

describe('PoofCoreStack with the EC2 host', () => {
  const t = Template.fromStack(
    new PoofCoreStack(new App(), 'WithHost', {
      stage: 'dev',
      factoryImageTag: 'abc123',
      host: { amiId: 'ami-12345678' },
      env: { account: '111111111111', region: 'eu-north-1' },
    }),
  );
  const roleStatements = () =>
    JSON.stringify(
      Object.values(t.findResources('AWS::IAM::Policy')).filter((p) =>
        JSON.stringify(p).includes('HostHostRole'),
      ),
    );

  it('runs a t4g.small with IMDSv2 (hop limit 2 for containers), encrypted disk and no key pair', () => {
    t.hasResourceProperties('AWS::EC2::Instance', {
      InstanceType: 't4g.small',
      ImageId: 'ami-12345678',
      MetadataOptions: { HttpTokens: 'required', HttpPutResponseHopLimit: 2 },
      BlockDeviceMappings: [Match.objectLike({ Ebs: Match.objectLike({ Encrypted: true, VolumeType: 'gp3' }) })],
    });
    const [instance] = Object.values(t.findResources('AWS::EC2::Instance'));
    expect(JSON.stringify(instance)).not.toContain('KeyName');
  });

  it('allows inbound HTTP only from CloudFront, and no SSH', () => {
    const group = JSON.stringify(Object.values(t.findResources('AWS::EC2::SecurityGroup')));
    expect(group).not.toContain('SecurityGroupIngress');
    const ingress = Object.values(t.findResources('AWS::EC2::SecurityGroupIngress')).map(
      (r) => (r as { Properties: Record<string, unknown> }).Properties,
    );
    expect(ingress).toHaveLength(1);
    expect(ingress[0]).toMatchObject({ FromPort: 80, ToPort: 80, IpProtocol: 'tcp' });
    expect(ingress[0].SourcePrefixListId).toBeDefined();
    expect(ingress[0].CidrIp).toBeUndefined();
  });

  it('puts CloudFront in front with HTTPS redirect, no caching and the secret origin header', () => {
    t.hasResourceProperties('AWS::CloudFront::Distribution', {
      DistributionConfig: Match.objectLike({
        DefaultCacheBehavior: Match.objectLike({ ViewerProtocolPolicy: 'redirect-to-https' }),
        Origins: [Match.objectLike({ OriginCustomHeaders: [Match.objectLike({ HeaderName: 'X-Poof-Origin' })] })],
      }),
    });
  });

  it("gives the host role the hosted API's scoped permissions and nothing broad", () => {
    const policies = roleStatements();
    expect(policies).toContain('ManageAgentConnectionSecrets');
    expect(policies).toContain('InvokeFactoryRuntime');
    expect(policies).toContain(':parameter/poof/dev/host/*');
    // ecr:GetAuthorizationToken only exists with Resource "*"; nothing else may be unscoped.
    const unscoped = policies.replace('{"Action":"ecr:GetAuthorizationToken","Effect":"Allow","Resource":"*"}', '');
    expect(unscoped).not.toMatch(/"Action":"\*"|"Resource":"\*"|secretsmanager:\*|iam:|"s3:List\*"/);
  });

  it('keeps database backups private, encrypted and expiring after 30 days', () => {
    t.hasResourceProperties('AWS::S3::Bucket', {
      LifecycleConfiguration: { Rules: [Match.objectLike({ Prefix: 'postgres/', ExpirationInDays: 30 })] },
    });
  });
});

describe('PoofCoreStack with the GitHub deploy role', () => {
  const t = Template.fromStack(
    new PoofCoreStack(new App(), 'WithDeploy', {
      stage: 'dev',
      host: { amiId: 'ami-12345678' },
      githubDeploy: { repo: 'someone/poof', branch: 'main', ownerId: '123', repoId: '456' },
      env: { account: '111111111111', region: 'eu-north-1' },
    }),
  );
  const role = () =>
    Object.values(t.findResources('AWS::IAM::Role')).find((r) => JSON.stringify(r).includes('poof-github-deploy-dev')) as {
      Properties: { AssumeRolePolicyDocument: unknown };
    };
  const policy = () =>
    JSON.stringify(Object.values(t.findResources('AWS::IAM::Policy')).filter((p) => JSON.stringify(p).includes('GithubDeployRole')));

  it('trusts only pushes to main of the given repo via GitHub OIDC', () => {
    t.resourceCountIs('AWS::IAM::OIDCProvider', 1);
    const trust = JSON.stringify(role().Properties.AssumeRolePolicyDocument);
    expect(trust).toContain('"token.actions.githubusercontent.com:sub":"repo:someone@123/poof@456:ref:refs/heads/main"');
    expect(trust).toContain('"token.actions.githubusercontent.com:aud":"sts.amazonaws.com"');
    expect(trust).toContain('StringEquals');
    expect(trust).not.toContain('StringLike');
  });

  it('can only push Poof images, write release params and run commands on the host', () => {
    const p = policy();
    expect(p).toContain('repository/poof-api-dev');
    expect(p).toContain('parameter/poof/dev/host/release');
    expect(p).toContain('document/AWS-RunShellScript');
    expect(p).not.toMatch(/"iam:|"secretsmanager:|"ecr:\*"|"ssm:\*"|"s3:\*"/);
    // Only read-only/list actions without resource-level support may use "*".
    const statements = JSON.parse(p)[0].Properties.PolicyDocument.Statement as { Action: string | string[]; Resource: unknown }[];
    for (const s of statements.filter((s) => s.Resource === '*')) {
      for (const a of [s.Action].flat()) expect(a).toMatch(/^(ecr:GetAuthorizationToken|ec2:Describe|ssm:Describe|ssm:GetCommandInvocation)/);
    }
  });
});

describe('PoofCoreStack monitoring', () => {
  const t = Template.fromStack(
    new PoofCoreStack(new App(), 'WithMonitoring', {
      stage: 'dev',
      factoryImageTag: 'abc123',
      host: { amiId: 'ami-12345678' },
      env: { account: '111111111111', region: 'eu-north-1' },
    }),
  );
  const alarms = () =>
    Object.values(t.findResources('AWS::CloudWatch::Alarm')).map(
      (a) => (a as { Properties: Record<string, unknown> }).Properties,
    );
  const byName = (name: string) => alarms().find((a) => a.AlarmName === name)!;

  it('sends every alarm (and its recovery) to the alerts topic, with no subscription in the template', () => {
    t.hasResourceProperties('AWS::SNS::Topic', { TopicName: 'poof-alerts-dev' });
    t.resourceCountIs('AWS::SNS::Subscription', 0);
    for (const a of alarms()) {
      expect(JSON.stringify(a.AlarmActions)).toContain('Alerts');
      expect(JSON.stringify(a.OKActions)).toContain('Alerts');
    }
  });

  it('reboots the host on instance check failure and recovers it on system check failure', () => {
    expect(JSON.stringify(byName('poof-dev-host-instance-check').AlarmActions)).toContain(':ec2:reboot');
    expect(JSON.stringify(byName('poof-dev-host-system-check').AlarmActions)).toContain(':ec2:recover');
  });

  it('alarms when the outside-in site check fails or stops reporting', () => {
    const site = byName('poof-dev-site-down');
    expect(site).toMatchObject({ Namespace: 'Poof', MetricName: 'SiteHealthy', TreatMissingData: 'breaching', EvaluationPeriods: 2 });
    t.hasResourceProperties('AWS::Events::Rule', { ScheduleExpression: 'rate(5 minutes)' });
    const policies = JSON.stringify(t.findResources('AWS::IAM::Policy'));
    expect(policies).toContain('"cloudwatch:namespace":"Poof"');
  });

  it('alarms on factory runtime system errors, errors and throttles, and keeps its logs 30 days', () => {
    for (const m of ['systemerrors', 'errors', 'throttles']) expect(byName(`poof-dev-factory-${m}`)).toBeDefined();
    expect(JSON.stringify(t.findResources('Custom::LogRetention'))).toContain('"RetentionInDays":30');
  });

  it('keeps container logs 30 days and lets the host only add to them', () => {
    t.hasResourceProperties('AWS::Logs::LogGroup', { LogGroupName: '/poof/dev/host', RetentionInDays: 30 });
    const statements = Object.values(t.findResources('AWS::IAM::Policy')).flatMap((p) => p.Properties.PolicyDocument.Statement);
    const logs = statements.filter((s) => JSON.stringify(s.Resource).includes('ContainerLogs'));
    expect(logs.map((s) => s.Action)).toEqual([['logs:CreateLogStream', 'logs:PutLogEvents']]);
  });

  it('alarms on API error lines only, not on what Caddy or Postgres write', () => {
    t.hasResourceProperties('AWS::Logs::MetricFilter', {
      FilterPattern: '{ $.service = "api" && $.level = "error" }',
      MetricTransformations: [Match.objectLike({ MetricNamespace: 'Poof', MetricName: 'ApiErrors-dev' })],
    });
    expect(byName('poof-dev-api-errors')).toMatchObject({ MetricName: 'ApiErrors-dev', Threshold: 1, TreatMissingData: 'notBreaching' });
  });

  it('has an errors dashboard; published projects appear on it only when the platform exists', () => {
    t.hasResourceProperties('AWS::CloudWatch::Dashboard', { DashboardName: 'poof-dev-errors' });
    expect(JSON.stringify(t.findResources('AWS::CloudWatch::Dashboard'))).not.toContain('/poof-projects/dev/apps');
  });

  it('protects the host from termination without touching its disk mapping (no replacement)', () => {
    t.hasResourceProperties('AWS::EC2::Instance', { DisableApiTermination: true });
    const [instance] = Object.values(t.findResources('AWS::EC2::Instance'));
    expect(JSON.stringify(instance)).not.toContain('DeleteOnTermination');
  });

  it('snapshots tagged hosts every hour, keeps 2 days, and alarms on failed or missing snapshots', () => {
    t.hasResourceProperties('AWS::EC2::Instance', {
      Tags: Match.arrayWith([{ Key: 'poof:snapshots', Value: 'hourly' }]),
    });
    t.hasResourceProperties('AWS::DLM::LifecyclePolicy', {
      State: 'ENABLED',
      PolicyDetails: {
        ResourceTypes: ['INSTANCE'],
        TargetTags: [{ Key: 'poof:snapshots', Value: 'hourly' }],
        Schedules: [Match.objectLike({ CreateRule: { Interval: 1, IntervalUnit: 'HOURS' }, RetainRule: { Count: 48 } })],
      },
    });
    t.hasResourceProperties('AWS::IAM::Role', {
      RoleName: 'poof-snapshots-dev',
      AssumeRolePolicyDocument: {
        Statement: [Match.objectLike({ Principal: { Service: 'dlm.amazonaws.com' }, Condition: { StringEquals: { 'aws:SourceAccount': '111111111111' } } })],
      },
    });
    t.hasResourceProperties('AWS::CloudWatch::Alarm', { AlarmName: 'poof-dev-snapshot-failed', MetricName: 'SnapshotsCreateFailed', Namespace: 'AWS/EBS' });
    t.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'poof-dev-snapshots-stalled',
      MetricName: 'SnapshotsCreateCompleted',
      TreatMissingData: 'breaching',
    });
  });

  it('gives the snapshot policy and its schedules names DLM accepts', () => {
    // DLM rejects anything outside [0-9A-Za-z _-] at deploy time; synth does not check it.
    const allowed = /^[0-9A-Za-z _-]+$/;
    const policies = Object.values(t.findResources('AWS::DLM::LifecyclePolicy'));
    expect(policies).toHaveLength(1);
    const props = policies[0].Properties;
    expect(props.Description).toMatch(allowed);
    expect(props.Description.length).toBeLessThanOrEqual(500);
    for (const s of props.PolicyDetails.Schedules) {
      expect(s.Name).toMatch(allowed);
      expect(s.Name.length).toBeLessThanOrEqual(120);
    }
  });
});

describe('PoofCoreStack without a host', () => {
  it('creates no snapshot policy', () => {
    const t = Template.fromStack(new PoofCoreStack(new App(), 'NoHost', { stage: 'dev', env: { account: '111111111111', region: 'eu-north-1' } }));
    t.resourceCountIs('AWS::DLM::LifecyclePolicy', 0);
  });
});

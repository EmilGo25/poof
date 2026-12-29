import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { PoofCoreStack } from '../lib/poof-core-stack.js';
import { PoofProjectsStack } from '../lib/projects-platform.js';

const env = { account: '111111111111', region: 'eu-north-1' };
const t = Template.fromStack(new PoofProjectsStack(new App(), 'Projects', { stage: 'dev', poofRepo: 'owner/poof', env }));
const json = t.toJSON();
const policies = (pred: (logicalId: string, r: any) => boolean) =>
  Object.entries(json.Resources)
    .filter(([id, r]: [string, any]) => (r.Type === 'AWS::IAM::Policy' || r.Type === 'AWS::IAM::ManagedPolicy') && pred(id, r))
    .flatMap(([, r]: [string, any]) => r.Properties.PolicyDocument.Statement);
const roleStatements = (prefix: string) => policies((id) => id.startsWith(prefix));
const flat = (x: unknown) => JSON.stringify(x);

describe('projects host', () => {
  it('accepts HTTP only from CloudFront, no SSH', () => {
    t.resourceCountIs('AWS::EC2::SecurityGroupIngress', 1);
    t.hasResourceProperties('AWS::EC2::SecurityGroupIngress', { FromPort: 80, ToPort: 80, SourcePrefixListId: Match.anyValue() });
    expect(flat(t.findResources('AWS::EC2::SecurityGroup'))).not.toContain('"FromPort":22');
  });

  it('keeps containers away from the instance role (IMDSv2, hop limit 1) and protects termination', () => {
    t.hasResourceProperties('AWS::EC2::Instance', {
      DisableApiTermination: true,
      MetadataOptions: { HttpTokens: 'required', HttpEndpoint: 'enabled', HttpPutResponseHopLimit: 1 },
      InstanceType: 't4g.small',
    });
  });

  it('can pull project images and read project config, and nothing of Poof itself', () => {
    const s = flat(roleStatements('HostRoleDefaultPolicy'));
    expect(s).toContain('repository/poof-proj-dev-*');
    expect(s).toContain('secret:poof-projects/dev/*');
    expect(s).toContain('parameter/poof-projects/dev/*');
    expect(s).not.toMatch(/secret:poof\/dev\//);
    expect(s).not.toContain('ecr:PutImage');
    expect(s).not.toContain('codebuild');
  });

  it('ships container logs to a 30-day group it can only add to', () => {
    t.hasResourceProperties('AWS::Logs::LogGroup', { LogGroupName: '/poof-projects/dev/apps', RetentionInDays: 30 });
    const logs = roleStatements('HostRoleDefaultPolicy').filter((s: any) => flat(s.Resource).includes('ContainerLogs'));
    expect(logs.map((s: any) => s.Action)).toEqual([['logs:CreateLogStream', 'logs:PutLogEvents']]);
  });

  it('runs Caddy, heal and backup units through the bundle wrapper', () => {
    const userData = flat(json.Resources[Object.keys(json.Resources).find((k) => json.Resources[k].Type === 'AWS::EC2::Instance')!].Properties.UserData);
    for (const unit of ['poof-projects.service', 'poof-projects-heal.timer', 'poof-projects-backup.timer']) expect(userData).toContain(unit);
    expect(userData).toContain('up|release|heal|backup|status');
  });
});

describe('builds', () => {
  it('is an ARM, privileged (docker) build with a 30-minute limit', () => {
    t.hasResourceProperties('AWS::CodeBuild::Project', {
      Name: 'poof-projects-build-dev',
      Environment: Match.objectLike({ Type: 'ARM_CONTAINER', PrivilegedMode: true }),
      TimeoutInMinutes: 30,
    });
  });

  it('blocks builds from the credentials and metadata endpoints', () => {
    const p = Object.values(t.findResources('AWS::CodeBuild::Project', { Properties: { Name: 'poof-projects-build-dev' } }))[0] as any;
    expect(p.Properties.Source.BuildSpec).toContain('iptables -I DOCKER-USER -d 169.254.170.2 -j DROP');
  });

  it('can push only to project repositories, with no secrets or CloudFormation', () => {
    const s = flat(roleStatements('BuildRoleDefaultPolicy'));
    expect(s).toContain('ecr:PutImage');
    expect(s).toContain('repository/poof-proj-dev-*');
    expect(s).not.toContain('secretsmanager');
    expect(s).not.toContain('cloudformation');
    expect(s).not.toContain('iam:PassRole');
    expect(s).not.toContain('lambda:');
  });

  it('can add Lambda packages, not read or delete them (D43)', () => {
    const s = roleStatements('BuildRoleDefaultPolicy').filter((x: any) => flat(x.Resource).includes('LambdaCode'));
    expect(s.map((x: any) => x.Action)).toEqual(['s3:PutObject']);
  });
});

describe('Lambda code bucket (D43)', () => {
  it('is versioned, never expires live code, and is readable by project functions only', () => {
    t.hasResourceProperties('AWS::S3::Bucket', {
      VersioningConfiguration: { Status: 'Enabled' },
      LifecycleConfiguration: { Rules: [{ NoncurrentVersionExpiration: { NoncurrentDays: 7 }, ExpiredObjectDeleteMarker: true, Status: 'Enabled' }] },
    });
    t.hasResourceProperties('AWS::S3::BucketPolicy', {
      PolicyDocument: Match.objectLike({
        Statement: Match.arrayWith([
          Match.objectLike({
            Sid: 'LambdaReadsCode',
            Condition: {
              StringEquals: { 'aws:SourceAccount': '111111111111' },
              ArnLike: { 'aws:SourceArn': 'arn:aws:lambda:eu-north-1:111111111111:web-function/poof-proj-dev-*/revision/*' },
            },
          }),
        ]),
      }),
    });
  });
});

describe('applying project stacks', () => {
  it('uses a CloudFormation role with only the catalog resource types', () => {
    const s = roleStatements('CfnExecRoleDefaultPolicy');
    const actions = s.flatMap((x: any) => [x.Action].flat()).filter(Boolean);
    expect(new Set(actions.map((a: string) => a.split(':')[0]))).toEqual(
      new Set(['ecr', 'secretsmanager', 'ssm', 'cloudfront', 'lambda', 's3', 'iam', 'logs']),
    );
  });

  it('lets that role write only app roles, with the boundary, for Lambda only (D43)', () => {
    const s = roleStatements('CfnExecRoleDefaultPolicy').filter((x: any) => flat(x.Action ?? '').includes('iam:'));
    for (const x of s) expect(x.Resource).toBe('arn:aws:iam::111111111111:role/poof-proj-dev-*');
    const writes = s.filter((x: any) => /iam:(Create|Put|Attach|Update|Pass)/.test(flat(x.Action)));
    expect(writes.map((x: any) => x.Sid)).toEqual(['WriteProjectRoles', 'PassProjectRoles']);
    expect(writes[0].Action).toEqual(['iam:CreateRole', 'iam:PutRolePolicy']);
    expect(writes[0].Condition).toEqual({ StringEquals: { 'iam:PermissionsBoundary': { Ref: expect.stringContaining('LambdaBoundary') } } });
    expect(writes[1].Condition).toEqual({ StringEquals: { 'iam:PassedToService': 'lambda.amazonaws.com' } });
    // Nothing takes the boundary off, attaches a managed policy or changes who may use a role.
    expect(flat(s)).not.toMatch(/PermissionsBoundary"[^:]|iam:(Attach|UpdateAssume|PutRolePermissions|DeleteRolePermissions)|iam:\*/);
  });

  it('caps app roles at project secrets and logs, never the platform secret', () => {
    const b = policies((_, r) => r.Properties.ManagedPolicyName === 'poof-projects-lambda-boundary-dev');
    expect(b.filter((x: any) => x.Effect === 'Allow').flatMap((x: any) => [x.Action].flat())).toEqual([
      'secretsmanager:GetSecretValue',
      'logs:CreateLogStream',
      'logs:PutLogEvents',
    ]);
    expect(flat(b.find((x: any) => x.Effect === 'Deny').Resource)).toContain('poof-projects/dev/platform/*');
  });

  it('lets that role change only distributions the project stacks made', () => {
    const manage = roleStatements('CfnExecRoleDefaultPolicy').find((x: any) => x.Sid === 'ManageProjectDistributions');
    expect(manage.Condition).toEqual({ StringEquals: { 'aws:ResourceTag/poof:managed-by': 'poof-projects' } });
  });

  it('keeps the platform secret and params read-only for project stacks', () => {
    const deny = roleStatements('CfnExecRoleDefaultPolicy').find((x: any) => x.Sid === 'PlatformReadOnly');
    expect(deny.Effect).toBe('Deny');
    expect(flat(deny.Resource)).toContain('poof-projects/dev/platform/*');
  });

  it('lets the apply build pass only that role, and touch only project stacks', () => {
    const s = roleStatements('ApplyRoleDefaultPolicy');
    const pass = s.find((x: any) => x.Sid === 'PassCfnRole');
    expect(pass.Condition).toEqual({ StringEquals: { 'iam:PassedToService': 'cloudformation.amazonaws.com' } });
    expect(flat(s.find((x: any) => x.Sid === 'ProjectStacks').Resource)).toContain('stack/PoofProject-dev-*/*');
    t.hasResourceProperties('AWS::CodeBuild::Project', {
      Name: 'poof-projects-apply-dev',
      Environment: Match.objectLike({ Type: 'ARM_CONTAINER', PrivilegedMode: false }),
    });
  });

  it('can upload templates to the bootstrap bucket, but not use the bootstrap roles', () => {
    const s = roleStatements('ApplyRoleDefaultPolicy');
    const upload = s.find((x: any) => x.Sid === 'CdkTemplateUpload');
    expect(flat(upload.Resource)).toContain('cdk-hnb659fds-assets-111111111111-eu-north-1');
    expect(flat(upload.Action)).not.toContain('s3:Delete');
    expect(flat(s)).not.toMatch(/sts:AssumeRole|cdk-hnb659fds-(deploy|cfn-exec)-role/);
  });

  it('checks out Poof at a full commit and validates its inputs', () => {
    const p = Object.values(t.findResources('AWS::CodeBuild::Project', { Properties: { Name: 'poof-projects-apply-dev' } }))[0] as any;
    const spec = p.Properties.Source.BuildSpec;
    expect(spec).toContain('^(diff|deploy|destroy)$');
    expect(spec).toContain('^[0-9a-f]{40}$');
    expect(spec).toContain('--role-arn');
  });
});

describe("Poof's control policy", () => {
  const s = policies((_, r) => r.Properties.ManagedPolicyName === 'poof-projects-control-dev');

  it('runs builds, releases to the host and sets project secrets', () => {
    const sids = s.map((x: any) => x.Sid);
    expect(sids).toEqual(expect.arrayContaining(['RunBuilds', 'ReleaseToHost', 'SetProjectSecrets', 'UploadSourcesAndSpecs']));
    expect(flat(s.find((x: any) => x.Sid === 'ReleaseToHost').Resource)).toContain('document/AWS-RunShellScript');
  });

  it('can delete only the per-environment release records (unpublish)', () => {
    const del = s.filter((x: any) => flat(x.Action).includes('ssm:Delete'));
    expect(del.map((x: any) => x.Sid)).toEqual(['DeleteReleaseRecords']);
    const res = flat(del[0].Resource);
    expect(res).toMatch(/parameter\/poof-projects\/dev\/\*\/qa\/release/);
    expect(res).toMatch(/parameter\/poof-projects\/dev\/\*\/prod\/release/);
    expect(res).not.toMatch(/platform/);
  });

  it('can read project logs, not change them (D40)', () => {
    const st = s.find((x: any) => x.Sid === 'ReadProjectLogs');
    expect(flat(st.Action)).toContain('logs:FilterLogEvents');
    expect(flat(st.Resource)).toContain('log-group:/poof-projects/dev/apps:*');
    expect(flat(s.map((x: any) => x.Action))).not.toMatch(/logs:(Put|Create|Delete)/);
  });

  it("can't change the platform or create infrastructure itself", () => {
    expect(s.find((x: any) => x.Sid === 'PlatformReadOnly').Effect).toBe('Deny');
    const actions = flat(s.filter((x: any) => x.Effect !== 'Deny').map((x: any) => x.Action));
    expect(actions).not.toMatch(/cloudformation:(Create|Update|Delete|ExecuteChangeSet)|iam:(?!PassRole)|cloudfront:|lambda:(Delete|Put|CreateWebFunction"|CreateWebFunctionEndpoint)/);
  });

  it('releases only to project functions, with their own roles, and calls only `next` (D43)', () => {
    const by = (sid: string) => s.find((x: any) => x.Sid === sid);
    expect(by('ReleaseToLambda').Resource).toEqual(
      ['', '/*'].map((x) => `arn:aws:lambda:eu-north-1:111111111111:web-function/poof-proj-dev-*${x}`),
    );
    expect(by('CheckLambdaRelease').Resource).toMatch(/web-function\/poof-proj-dev-\*\/endpoint\/next$/);
    expect(by('PassProjectRoles')).toMatchObject({
      Resource: 'arn:aws:iam::111111111111:role/poof-proj-dev-*',
      Condition: { StringEquals: { 'iam:PassedToService': 'lambda.amazonaws.com' } },
    });
  });
});

describe('alarms and parameters', () => {
  it('reboots or recovers the host and checks released project sites', () => {
    for (const name of ['poof-dev-projects-host-instance-check', 'poof-dev-projects-host-system-check', 'poof-dev-project-site-down']) {
      t.hasResourceProperties('AWS::CloudWatch::Alarm', { AlarmName: name });
    }
    t.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'poof-dev-project-site-down',
      TreatMissingData: 'breaching',
      AlarmActions: [Match.stringLikeRegexp(':poof-alerts-dev$')],
    });
  });

  it('publishes what project stacks, the host and Poof read', () => {
    for (const p of ['origin-domain', 'bundle', 'registry', 'artifacts-bucket', 'backups-bucket', 'host-instance-id', 'code-bucket', 'lambda-oac-id', 'viewer-host-function-arn']) {
      t.hasResourceProperties('AWS::SSM::Parameter', { Name: `/poof-projects/dev/platform/${p}` });
    }
    t.hasResourceProperties('AWS::SecretsManager::Secret', { Name: 'poof-projects/dev/platform/origin-secret' });
  });
});

describe('core stack with projects', () => {
  it("attaches the control policy to Poof's host role", () => {
    const core = Template.fromStack(new PoofCoreStack(new App(), 'Core', { stage: 'dev', host: {}, projects: true, env }));
    const roles = Object.values(core.findResources('AWS::IAM::Role')) as any[];
    expect(flat(roles.map((r) => r.Properties.ManagedPolicyArns))).toContain('policy/poof-projects-control-dev');
  });
});

describe('errors dashboard with projects', () => {
  it('shows the published projects too', () => {
    const core = Template.fromStack(new PoofCoreStack(new App(), 'CoreLogs', { stage: 'dev', host: {}, projects: true, env }));
    expect(flat(core.findResources('AWS::CloudWatch::Dashboard'))).toContain('/poof-projects/dev/apps');
  });
});

describe('projects host snapshots', () => {
  it('tags the projects host for the hourly snapshot policy', () => {
    t.hasResourceProperties('AWS::EC2::Instance', { Tags: Match.arrayWith([{ Key: 'poof:snapshots', Value: 'hourly' }]) });
  });
});

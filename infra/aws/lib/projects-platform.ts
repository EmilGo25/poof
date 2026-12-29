import { CfnOutput, Duration, Fn, RemovalPolicy, Stack, Tags, type StackProps } from 'aws-cdk-lib';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as cwActions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as codebuild from 'aws-cdk-lib/aws-codebuild';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { Asset } from 'aws-cdk-lib/aws-s3-assets';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';
import { buildSync } from 'esbuild';
import { copyFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  applyProjectName,
  buildProjectName,
  cfnExecRoleName,
  controlPolicyName,
  LAMBDA_ENDPOINTS,
  LAMBDA_PLACEHOLDER_KEY,
  lambdaBoundaryName,
  platformOriginSecretName,
  platformParamPrefix,
  projectLogGroupName,
  projectStackName,
  SNAPSHOT_TAG,
} from '../../projects/lib/names.js';
import { containerLogGroup } from './logging.js';

export interface PoofProjectsStackProps extends StackProps {
  stage: 'dev' | 'prod';
  /** Pinned AMI id, shared with Poof's host (scripts/deploy-host.sh records it once). */
  amiId?: string;
  /** Poof's own public repo; the apply build checks it out at the deployed commit. */
  poofRepo: string;
}

const NAMESPACE = 'Poof';

/**
 * The platform under published projects (D37, docs/SYSTEM_DESIGN.md §4.6):
 *  - the projects host (EC2), separate from Poof's: project containers, one Docker network per
 *    project and environment, Caddy routing by the X-Poof-Project header CloudFront sends
 *  - poof-projects-build: builds a project's image from a source zip; can only push images and
 *    add Lambda packages
 *  - poof-projects-apply: runs cdk diff/deploy/destroy for one project stack (infra/projects)
 *    through poof-projects-cfn, a CloudFormation role limited to the catalog's resource types
 *  - for apps on Lambda (D43): the code bucket, the permissions boundary of their roles, and the
 *    CloudFront pieces they share
 *  - poof-projects-control: the managed policy Poof's API gets (start builds, read their logs,
 *    release to the host, set project secrets), attached by the core stack
 *  - alarms: host status checks and an outside-in check of every released project environment
 */
export class PoofProjectsStack extends Stack {
  readonly controlPolicy: iam.ManagedPolicy;

  constructor(scope: Construct, id: string, props: PoofProjectsStackProps) {
    super(scope, id, props);
    const { stage } = props;
    const ephemeral = stage === 'dev';
    const params = platformParamPrefix(stage);
    const arn = (service: string, resource: string, region = this.region) =>
      `arn:aws:${service}:${region}:${this.account}:${resource}`;
    const projectRepos = arn('ecr', `repository/poof-proj-${stage}-*`);
    const projectSecrets = arn('secretsmanager', `secret:poof-projects/${stage}/*`);
    const platformSecrets = arn('secretsmanager', `secret:poof-projects/${stage}/platform/*`);
    const projectParams = arn('ssm', `parameter/poof-projects/${stage}/*`);
    const platformParams = arn('ssm', `parameter${params}/*`);
    // Published apps on Lambda (D43): functions and roles share the poof-proj-<stage>- prefix.
    const projectFunctions = [`web-function/poof-proj-${stage}-*`, `web-function/poof-proj-${stage}-*/*`].map((r) => arn('lambda', r));
    const projectRoles = `arn:aws:iam::${this.account}:role/poof-proj-${stage}-*`;
    const projectFunctionLogs = arn('logs', `log-group:/poof-projects/${stage}/lambda/*`);
    const projectStacks = arn('cloudformation', `stack/${projectStackName(stage, '*')}/*`);

    const topic = sns.Topic.fromTopicArn(this, 'Alerts', arn('sns', `poof-alerts-${stage}`));
    const notify = new cwActions.SnsAction(topic);

    // --- shared secrets and buckets ---
    const originSecret = new secretsmanager.Secret(this, 'OriginSecret', {
      secretName: platformOriginSecretName(stage),
      description: 'Header value every project distribution sends to the projects host; requests without it get 403',
      generateSecretString: { excludePunctuation: true, passwordLength: 40 },
    });
    const bucketDefaults = {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
    };
    // Source zips (Poof uploads a repo snapshot per build) and specs (per apply run).
    const artifacts = new s3.Bucket(this, 'Artifacts', {
      ...bucketDefaults,
      lifecycleRules: [{ expiration: Duration.days(7) }],
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const backups = new s3.Bucket(this, 'Backups', {
      ...bucketDefaults,
      lifecycleRules: [{ prefix: 'postgres/', expiration: Duration.days(30) }],
      removalPolicy: RemovalPolicy.RETAIN, // backups outlive the stack on purpose
    });

    // Code of the apps on Lambda. Lambda reads it from here whenever it starts an app, so nothing
    // expires; an unpublish deletes the project's prefix. Versioned because Lambda requires it.
    const code = new s3.Bucket(this, 'LambdaCode', {
      ...bucketDefaults,
      versioned: true,
      lifecycleRules: [{ noncurrentVersionExpiration: Duration.days(7), expiredObjectDeleteMarker: true }],
      removalPolicy: ephemeral ? RemovalPolicy.DESTROY : RemovalPolicy.RETAIN,
    });
    code.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: 'LambdaReadsCode',
        principals: [new iam.ServicePrincipal('lambda.amazonaws.com')],
        actions: ['s3:GetObject', 's3:GetObjectVersion'],
        resources: [code.arnForObjects('*')],
        conditions: {
          StringEquals: { 'aws:SourceAccount': this.account },
          ArnLike: { 'aws:SourceArn': arn('lambda', `web-function/poof-proj-${stage}-*/revision/*`) },
        },
      }),
    );
    // What the roles of those apps can do at most, whatever a project stack gives them.
    const boundary = new iam.ManagedPolicy(this, 'LambdaBoundary', {
      managedPolicyName: lambdaBoundaryName(stage),
      description: 'Poof: the most a published app on Lambda may do: read project secrets, write its logs',
      statements: [
        new iam.PolicyStatement({ actions: ['secretsmanager:GetSecretValue'], resources: [projectSecrets] }),
        new iam.PolicyStatement({ actions: ['logs:CreateLogStream', 'logs:PutLogEvents'], resources: [projectFunctionLogs] }),
        new iam.PolicyStatement({ effect: iam.Effect.DENY, actions: ['secretsmanager:*'], resources: [platformSecrets] }),
      ],
    });
    // Shared by every distribution in front of Lambda: CloudFront signs its requests, and passes on
    // the address the visitor used (Lambda needs its own name in Host).
    const oac = new cloudfront.CfnOriginAccessControl(this, 'LambdaOac', {
      originAccessControlConfig: {
        name: `poof-projects-lambda-${stage}`,
        originAccessControlOriginType: 'lambda',
        signingBehavior: 'always-amz-auth',
        signingProtocol: 'sigv4',
      },
    });
    const viewerHost = new cloudfront.Function(this, 'ViewerHost', {
      functionName: `poof-projects-viewer-host-${stage}`,
      comment: 'Poof: copy Host to X-Forwarded-Host for published apps on Lambda',
      runtime: cloudfront.FunctionRuntime.JS_2_0,
      code: cloudfront.FunctionCode.fromInline(
        "function handler(event) { var r = event.request; r.headers['x-forwarded-host'] = { value: r.headers.host.value }; return r; }",
      ),
    });
    const lambdaKit = new Asset(this, 'LambdaKit', { path: lambdaKitDir() });

    // --- network: one public subnet, no NAT; HTTP from CloudFront only ---
    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 1,
      natGateways: 0,
      ipAddresses: ec2.IpAddresses.cidr('10.41.0.0/24'),
      subnetConfiguration: [{ name: 'public', subnetType: ec2.SubnetType.PUBLIC, cidrMask: 26 }],
      restrictDefaultSecurityGroup: false,
    });
    const sg = new ec2.SecurityGroup(this, 'HostSg', {
      vpc,
      description: 'Poof projects host: HTTP from CloudFront only; no SSH',
      allowAllOutbound: true,
    });
    const cloudfrontRanges = ec2.PrefixList.fromLookup(this, 'CloudFrontRanges', {
      prefixListName: 'com.amazonaws.global.cloudfront.origin-facing',
    });
    sg.addIngressRule(ec2.Peer.prefixList(cloudfrontRanges.prefixListId), ec2.Port.tcp(80), 'CloudFront origin-facing');

    // --- the projects host: pulls project images, reads project config, writes backups ---
    const role = new iam.Role(this, 'HostRole', {
      assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
      description: 'Poof projects host: no access to Poof itself',
      managedPolicies: [iam.ManagedPolicy.fromAwsManagedPolicyName('AmazonSSMManagedInstanceCore')],
    });
    role.addToPolicy(new iam.PolicyStatement({ sid: 'EcrLogin', actions: ['ecr:GetAuthorizationToken'], resources: ['*'] }));
    role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'PullProjectImages',
        actions: ['ecr:BatchGetImage', 'ecr:GetDownloadUrlForLayer', 'ecr:BatchCheckLayerAvailability'],
        resources: [projectRepos],
      }),
    );
    role.addToPolicy(
      new iam.PolicyStatement({ sid: 'ReadProjectSecrets', actions: ['secretsmanager:GetSecretValue'], resources: [projectSecrets] }),
    );
    role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ReadProjectParams',
        actions: ['ssm:GetParameter', 'ssm:GetParametersByPath'],
        resources: [projectParams],
      }),
    );
    backups.grantPut(role, 'postgres/*');
    // Docker on the host ships the logs, so project containers need no AWS access for it.
    containerLogGroup(this, projectLogGroupName(stage), ephemeral).grantWrite(role);

    const bundle = new Asset(this, 'Bundle', { path: fileURLToPath(new URL('../../projects-host', import.meta.url)) });
    role.addToPolicy(
      new iam.PolicyStatement({ actions: ['s3:GetObject'], resources: [bundle.bucket.arnForObjects(bundle.s3ObjectKey)] }),
    );

    const userData = ec2.UserData.forLinux();
    userData.addCommands(
      'set -euxo pipefail',
      `printf 'STAGE=%s\\nREGION=%s\\n' ${stage} ${this.region} > /etc/poof-projects.conf`,
      'if [ ! -f /swapfile ]; then fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile && echo "/swapfile none swap sw 0 0" >> /etc/fstab; fi; swapon -a',
      'dnf install -y docker dnf-automatic unzip jq',
      'systemctl enable --now docker',
      "sed -i 's/^upgrade_type.*/upgrade_type = security/; s/^apply_updates.*/apply_updates = yes/' /etc/dnf/automatic.conf",
      'systemctl enable --now dnf-automatic.timer',
      // poof-projects: fetch the newest script bundle (path in SSM), then run one of its commands.
      // Poof runs releases through it (SSM Run Command), so every release uses current scripts.
      `cat > /usr/local/bin/poof-projects <<'SCRIPT'
#!/usr/bin/env bash
set -euo pipefail
source /etc/poof-projects.conf
export AWS_REGION="$REGION"
exec 8>/var/lock/poof-projects-bundle.lock; flock 8
URL=$(aws ssm get-parameter --name "/poof-projects/$STAGE/platform/bundle" --query Parameter.Value --output text)
if [ "$URL" != "$(cat /opt/poof-projects/bundle-url 2>/dev/null)" ]; then
  rm -rf /opt/poof-projects/next && mkdir -p /opt/poof-projects/next
  aws s3 cp --quiet "$URL" /opt/poof-projects/bundle.zip && unzip -qo /opt/poof-projects/bundle.zip -d /opt/poof-projects/next
  chmod +x /opt/poof-projects/next/*.sh
  rm -rf /opt/poof-projects/current && mv /opt/poof-projects/next /opt/poof-projects/current
  echo "$URL" > /opt/poof-projects/bundle-url
fi
flock -u 8
CMD="\${1:?usage: poof-projects <command> [args]}"; shift
case "$CMD" in
  up|release|heal|backup|status) exec "/opt/poof-projects/current/$CMD.sh" "$@" ;;
  *) echo "unknown command: $CMD" >&2; exit 2 ;;
esac
SCRIPT`,
      'chmod 755 /usr/local/bin/poof-projects',
      ...unit('poof-projects', 'Poof projects host: Caddy and routes', 'up', { oneshot: true, wantedBy: 'multi-user.target' }),
      ...unit('poof-projects-heal', 'Restart project containers that fail their health check', 'heal'),
      ...timer('poof-projects-heal', 'Project health checks every minute', 'OnBootSec=2min\nOnUnitActiveSec=1min'),
      ...unit('poof-projects-backup', 'Back up project prod databases to S3', 'backup'),
      ...timer('poof-projects-backup', 'Daily project database backups', 'OnCalendar=*-*-* 03:45:00 UTC\nPersistent=true'),
      'systemctl daemon-reload',
      'systemctl enable poof-projects.service poof-projects-heal.timer poof-projects-backup.timer',
      'systemctl start poof-projects-heal.timer poof-projects-backup.timer',
      'systemctl start poof-projects.service || true',
    );

    const instance = new ec2.Instance(this, 'Host', {
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      instanceType: ec2.InstanceType.of(ec2.InstanceClass.T4G, ec2.InstanceSize.SMALL),
      machineImage: props.amiId
        ? ec2.MachineImage.genericLinux({ [this.region]: props.amiId })
        : ec2.MachineImage.latestAmazonLinux2023({ cpuType: ec2.AmazonLinuxCpuType.ARM_64 }),
      securityGroup: sg,
      role,
      userData,
      blockDevices: [
        { deviceName: '/dev/xvda', volume: ec2.BlockDeviceVolume.ebs(30, { volumeType: ec2.EbsDeviceVolumeType.GP3, encrypted: true }) },
      ],
      // Project databases live on this disk (see the host in host.ts for the same reasoning).
      disableApiTermination: true,
    });
    // Hourly snapshots come from the core stack's Data Lifecycle Manager policy (snapshots.ts).
    Tags.of(instance).add(SNAPSHOT_TAG.key, SNAPSHOT_TAG.value);
    (instance.node.defaultChild as ec2.CfnInstance).addPropertyOverride('MetadataOptions', {
      HttpTokens: 'required',
      HttpEndpoint: 'enabled',
      // 1, not 2: project containers must not reach the instance role. Only the host's own
      // scripts (not in a container) use it.
      HttpPutResponseHopLimit: 1,
    });
    if (!ephemeral) instance.applyRemovalPolicy(RemovalPolicy.RETAIN);
    const eip = new ec2.CfnEIP(this, 'Ip', { domain: 'vpc', instanceId: instance.instanceId });
    const originHost = Fn.join('', ['ec2-', Fn.join('-', Fn.split('.', eip.ref)), `.${this.region}.compute.amazonaws.com`]);
    const instanceArn = arn('ec2', `instance/${instance.instanceId}`);

    // --- builds: untrusted repo code runs here (Dockerfile RUN), so the role can only push images ---
    const buildLogs = new logs.LogGroup(this, 'BuildLogs', {
      logGroupName: `/poof-projects/${stage}/build`,
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const build = new codebuild.Project(this, 'Build', {
      projectName: buildProjectName(stage),
      description: 'Poof: build one published project image from a source zip (D37)',
      source: codebuild.Source.s3({ bucket: artifacts, path: 'sources/none.zip' }),
      environment: {
        buildImage: codebuild.LinuxArmBuildImage.AMAZON_LINUX_2023_STANDARD_3_0,
        computeType: codebuild.ComputeType.SMALL,
        privileged: true, // docker build
      },
      environmentVariables: {
        STAGE: { value: stage },
        REGISTRY: { value: `${this.account}.dkr.ecr.${this.region}.amazonaws.com` },
        RUNTIME: { value: 'ec2' },
        CODE_BUCKET: { value: code.bucketName },
        LAMBDA_KIT: { value: lambdaKit.s3ObjectUrl },
      },
      timeout: Duration.minutes(30),
      logging: { cloudWatch: { logGroup: buildLogs } },
      buildSpec: codebuild.BuildSpec.fromObject({
        version: '0.2',
        phases: {
          install: { 'runtime-versions': { nodejs: 22 } }, // for pack.mjs
          pre_build: {
            commands: [
              'set -eu',
              'echo "$PROJECT" | grep -Eq "^[a-z0-9][a-z0-9-]{0,39}$"',
              'echo "$TAG" | grep -Eq "^[A-Za-z0-9._-]{1,128}$"',
              'echo "$RUNTIME" | grep -Eq "^(ec2|lambda)$"',
              // Outside the source folder, and before any of the repo's code runs.
              'if [ "$RUNTIME" = lambda ]; then aws s3 cp --quiet "$LAMBDA_KIT" /tmp/kit.zip && unzip -q /tmp/kit.zip -d /tmp/kit; fi',
              // Builds can't reach this container's credentials or the instance metadata.
              'iptables -I DOCKER-USER -d 169.254.170.2 -j DROP && iptables -I DOCKER-USER -d 169.254.169.254 -j DROP',
              'aws ecr get-login-password | docker login --username AWS --password-stdin "$REGISTRY"',
            ],
          },
          build: {
            commands: [
              // A GitHub zipball has one top-level folder: the repo at that commit.
              'cd "$(find . -mindepth 1 -maxdepth 1 -type d | head -1)"',
              'IMAGE="$REGISTRY/poof-proj-$STAGE-$PROJECT:$TAG"',
              'docker build --pull --platform linux/arm64 -f "$DOCKERFILE" -t "$IMAGE" "$CONTEXT"',
              // Lambda apps: the image is only a build step; its app folder becomes the package.
              'if [ "$RUNTIME" = lambda ]; then node /tmp/kit/pack.mjs "$IMAGE" /tmp/app.zip && aws s3 cp --quiet /tmp/app.zip "s3://$CODE_BUCKET/$PROJECT/$TAG.zip"; else docker push "$IMAGE"; fi',
            ],
          },
        },
      }),
    });
    build.addToRolePolicy(new iam.PolicyStatement({ sid: 'EcrLogin', actions: ['ecr:GetAuthorizationToken'], resources: ['*'] }));
    build.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'PushProjectImages',
        actions: [
          'ecr:BatchCheckLayerAvailability',
          'ecr:InitiateLayerUpload',
          'ecr:UploadLayerPart',
          'ecr:CompleteLayerUpload',
          'ecr:PutImage',
          'ecr:BatchGetImage',
          'ecr:GetDownloadUrlForLayer',
        ],
        resources: [projectRepos],
      }),
    );
    artifacts.grantRead(build, 'sources/*');
    lambdaKit.grantRead(build);
    build.addToRolePolicy(
      new iam.PolicyStatement({ sid: 'AddLambdaPackages', actions: ['s3:PutObject'], resources: [code.arnForObjects('*')] }),
    );

    // --- CloudFormation execution role for project stacks: the catalog's resource types only ---
    const cfnRole = new iam.Role(this, 'CfnExecRole', {
      roleName: cfnExecRoleName(stage),
      assumedBy: new iam.ServicePrincipal('cloudformation.amazonaws.com'),
      description: 'Poof: creates published project stacks; catalog resource types only, app roles only within a boundary',
    });
    const cfnStatements = [
      new iam.PolicyStatement({ sid: 'ProjectRepos', actions: ['ecr:*'], resources: [projectRepos] }),
      new iam.PolicyStatement({ sid: 'ProjectSecrets', actions: ['secretsmanager:*'], resources: [projectSecrets] }),
      new iam.PolicyStatement({ sid: 'RandomPasswords', actions: ['secretsmanager:GetRandomPassword'], resources: ['*'] }),
      new iam.PolicyStatement({
        sid: 'ProjectParams',
        actions: [
          'ssm:PutParameter',
          'ssm:DeleteParameter',
          'ssm:GetParameter',
          'ssm:GetParameters',
          'ssm:AddTagsToResource',
          'ssm:RemoveTagsFromResource',
          'ssm:ListTagsForResource',
        ],
        resources: [projectParams],
      }),
      new iam.PolicyStatement({ sid: 'DescribeParams', actions: ['ssm:DescribeParameters'], resources: ['*'] }),
      new iam.PolicyStatement({
        sid: 'CreateProjectDistributions',
        actions: ['cloudfront:CreateDistribution', 'cloudfront:TagResource'],
        resources: [`arn:aws:cloudfront::${this.account}:distribution/*`],
      }),
      new iam.PolicyStatement({
        sid: 'ManageProjectDistributions',
        actions: [
          'cloudfront:GetDistribution',
          'cloudfront:GetDistributionConfig',
          'cloudfront:UpdateDistribution',
          'cloudfront:DeleteDistribution',
          'cloudfront:UntagResource',
          'cloudfront:ListTagsForResource',
        ],
        resources: [`arn:aws:cloudfront::${this.account}:distribution/*`],
        // Only distributions the project stacks made, never Poof's own.
        conditions: { StringEquals: { 'aws:ResourceTag/poof:managed-by': 'poof-projects' } },
      }),
      // Apps on Lambda (D43).
      new iam.PolicyStatement({
        sid: 'ProjectFunctions',
        actions: [
          ...['WebFunction', 'WebFunctionRevision', 'WebFunctionEndpoint'].flatMap((r) => [`lambda:Create${r}`, `lambda:Get${r}`, `lambda:Delete${r}`]),
          'lambda:UpdateWebFunctionEndpoint',
          'lambda:ListWebFunctionRevisions',
          'lambda:ListWebFunctionEndpoints',
          'lambda:PutResourcePolicy',
          'lambda:GetResourcePolicy',
          'lambda:DeleteResourcePolicy',
          'lambda:TagResource',
          'lambda:UntagResource',
          'lambda:ListTags',
        ],
        resources: projectFunctions,
      }),
      new iam.PolicyStatement({
        sid: 'PlaceholderCode',
        actions: ['s3:GetObject', 's3:GetObjectVersion'],
        resources: [code.arnForObjects(LAMBDA_PLACEHOLDER_KEY)],
      }),
      // Roles can be written only with the boundary attached, and nothing here can take it off.
      new iam.PolicyStatement({
        sid: 'WriteProjectRoles',
        actions: ['iam:CreateRole', 'iam:PutRolePolicy'],
        resources: [projectRoles],
        conditions: { StringEquals: { 'iam:PermissionsBoundary': boundary.managedPolicyArn } },
      }),
      new iam.PolicyStatement({
        sid: 'ManageProjectRoles',
        actions: [
          'iam:GetRole',
          'iam:GetRolePolicy',
          'iam:ListRolePolicies',
          'iam:ListAttachedRolePolicies',
          'iam:DeleteRole',
          'iam:DeleteRolePolicy',
          'iam:TagRole',
          'iam:UntagRole',
        ],
        resources: [projectRoles],
      }),
      new iam.PolicyStatement({
        sid: 'PassProjectRoles',
        actions: ['iam:PassRole'],
        resources: [projectRoles],
        conditions: { StringEquals: { 'iam:PassedToService': 'lambda.amazonaws.com' } },
      }),
      new iam.PolicyStatement({
        sid: 'ProjectFunctionLogs',
        actions: [
          'logs:CreateLogGroup',
          'logs:DeleteLogGroup',
          'logs:PutRetentionPolicy',
          'logs:DeleteRetentionPolicy',
          'logs:TagResource',
          'logs:UntagResource',
          'logs:ListTagsForResource',
        ],
        resources: [projectFunctionLogs],
      }),
      new iam.PolicyStatement({ sid: 'DescribeLogGroups', actions: ['logs:DescribeLogGroups'], resources: ['*'] }),
      // The platform's own secret and params are read-only for project stacks.
      new iam.PolicyStatement({
        sid: 'PlatformReadOnly',
        effect: iam.Effect.DENY,
        notActions: ['secretsmanager:GetSecretValue', 'secretsmanager:DescribeSecret', 'ssm:GetParameter', 'ssm:GetParameters'],
        resources: [platformSecrets, platformParams],
      }),
    ];
    cfnStatements.forEach((s) => cfnRole.addToPolicy(s));

    // --- apply: cdk diff/deploy/destroy of one project stack, from Poof's repo at the deployed commit ---
    const applyLogs = new logs.LogGroup(this, 'ApplyLogs', {
      logGroupName: `/poof-projects/${stage}/apply`,
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const apply = new codebuild.Project(this, 'Apply', {
      projectName: applyProjectName(stage),
      description: 'Poof: cdk diff/deploy/destroy for one published project stack (D37)',
      environment: {
        buildImage: codebuild.LinuxArmBuildImage.AMAZON_LINUX_2023_STANDARD_3_0,
        computeType: codebuild.ComputeType.SMALL,
      },
      environmentVariables: {
        STAGE: { value: stage },
        POOF_REPO: { value: props.poofRepo },
        ARTIFACTS_BUCKET: { value: artifacts.bucketName },
        CODE_BUCKET: { value: code.bucketName },
        CFN_ROLE_ARN: { value: cfnRole.roleArn },
        POOF_AWS_ACCOUNT: { value: this.account },
      },
      timeout: Duration.minutes(30),
      logging: { cloudWatch: { logGroup: applyLogs } },
      buildSpec: codebuild.BuildSpec.fromObject({
        version: '0.2',
        env: { variables: { DATABASE_URL: 'postgresql://unused@localhost/unused', npm_config_engine_strict: 'false', FORCE_COLOR: '0' } },
        phases: {
          install: { 'runtime-versions': { nodejs: 22 } },
          build: {
            commands: [
              'set -eu',
              'echo "$ACTION" | grep -Eq "^(diff|deploy|destroy)$"',
              'echo "$POOF_COMMIT" | grep -Eq "^[0-9a-f]{40}$"',
              'echo "$SPEC_KEY" | grep -Eq "^specs/[A-Za-z0-9._/-]+\\.yaml$"',
              'git init -q poof && cd poof',
              'git fetch -q --depth 1 "https://github.com/$POOF_REPO.git" "$POOF_COMMIT" && git checkout -q FETCH_HEAD',
              'npm ci --no-audit --no-fund --ignore-scripts -w @poof/manifest -w @poof/infra-projects',
              'npm run build -w @poof/manifest',
              'aws s3 cp --quiet "s3://$ARTIFACTS_BUCKET/$SPEC_KEY" /tmp/poof.yaml',
              'cd infra/projects',
              // Lambda functions need some code before their first release.
              `if [ "$ACTION" = deploy ] && ! aws s3api head-object --bucket "$CODE_BUCKET" --key ${LAMBDA_PLACEHOLDER_KEY} >/dev/null 2>&1; then zip -qj /tmp/placeholder.zip placeholder/index.js && aws s3 cp --quiet /tmp/placeholder.zip "s3://$CODE_BUCKET/${LAMBDA_PLACEHOLDER_KEY}"; fi`,
              // The workspace's pinned CDK CLI, called directly (npx printed "Unknown option(s): --").
              'CDK="../../node_modules/.bin/cdk -c manifest=/tmp/poof.yaml -c stage=$STAGE"',
              'case "$ACTION" in diff) $CDK diff ;; deploy) $CDK deploy --role-arn "$CFN_ROLE_ARN" --require-approval never ;; destroy) $CDK destroy --role-arn "$CFN_ROLE_ARN" --force ;; esac',
              // Unpublish: the project's Lambda packages, once nothing runs them. The spec is JSON.
              'if [ "$ACTION" = destroy ]; then PROJECT="$(jq -er .name /tmp/poof.yaml)"; echo "$PROJECT" | grep -Eq "^[a-z0-9][a-z0-9-]{0,39}$" && aws s3 rm --quiet --recursive "s3://$CODE_BUCKET/$PROJECT/"; fi',
            ],
          },
        },
      }),
    });
    apply.addToRolePolicy(
      new iam.PolicyStatement({ sid: 'ProjectStacks', actions: ['cloudformation:*'], resources: [projectStacks] }),
    );
    apply.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'CloudFormationRead',
        actions: ['cloudformation:ValidateTemplate', 'cloudformation:GetTemplateSummary', 'cloudformation:ListExports'],
        resources: ['*'],
      }),
    );
    apply.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'PassCfnRole',
        actions: ['iam:PassRole'],
        resources: [cfnRole.roleArn],
        conditions: { StringEquals: { 'iam:PassedToService': 'cloudformation.amazonaws.com' } },
      }),
    );
    artifacts.grantRead(apply, 'specs/*');
    apply.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'LambdaPlaceholder',
        actions: ['s3:GetObject', 's3:PutObject'],
        resources: [code.arnForObjects(LAMBDA_PLACEHOLDER_KEY)],
      }),
    );
    apply.addToRolePolicy(
      new iam.PolicyStatement({ sid: 'DeleteLambdaPackages', actions: ['s3:DeleteObject'], resources: [code.arnForObjects('*')] }),
    );
    apply.addToRolePolicy(new iam.PolicyStatement({ sid: 'ListLambdaPackages', actions: ['s3:ListBucket'], resources: [code.bucketArn] }));
    // CloudFormation resolves the stack's SSM parameter and secret references with the caller's
    // permissions, and the CDK CLI may check the bootstrap version parameter.
    apply.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'ResolvePlatformRefs',
        actions: ['ssm:GetParameter', 'ssm:GetParameters'],
        resources: [platformParams, arn('ssm', 'parameter/cdk-bootstrap/*')],
      }),
    );
    originSecret.grantRead(apply);
    // The CDK CLI uploads the stack template to the bootstrap's file-assets bucket and deploys
    // from there (and diffs through a change set). Objects only; the stack itself is still created
    // through poof-projects-cfn, never the bootstrap's admin execution role.
    const bootstrapBucket = `arn:aws:s3:::cdk-hnb659fds-assets-${this.account}-${this.region}`;
    apply.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'CdkTemplateUpload',
        actions: ['s3:GetObject', 's3:PutObject', 's3:ListBucket', 's3:GetBucketLocation', 's3:GetEncryptionConfiguration'],
        resources: [bootstrapBucket, `${bootstrapBucket}/*`],
      }),
    );

    // --- what Poof's API may do here (attached to Poof's host role by the core stack) ---
    this.controlPolicy = new iam.ManagedPolicy(this, 'ControlPolicy', {
      managedPolicyName: controlPolicyName(stage),
      description: 'Poof API: run project builds and applies, release to the projects host, set project secrets',
      statements: [
        new iam.PolicyStatement({
          sid: 'RunBuilds',
          actions: ['codebuild:StartBuild', 'codebuild:BatchGetBuilds', 'codebuild:StopBuild'],
          resources: [build.projectArn, apply.projectArn],
        }),
        new iam.PolicyStatement({
          sid: 'ReadBuildLogs',
          actions: ['logs:GetLogEvents', 'logs:FilterLogEvents'],
          resources: [buildLogs.logGroupArn, applyLogs.logGroupArn].map((a) => `${a}:*`),
        }),
        // Self-healing (D40): Poof looks for errors in the published projects' container logs.
        new iam.PolicyStatement({
          sid: 'ReadProjectLogs',
          actions: ['logs:FilterLogEvents'],
          resources: [`${arn('logs', `log-group:${projectLogGroupName(stage)}`)}:*`, projectFunctionLogs],
        }),
        new iam.PolicyStatement({
          sid: 'UploadSourcesAndSpecs',
          actions: ['s3:PutObject', 's3:GetObject'],
          resources: [artifacts.arnForObjects('sources/*'), artifacts.arnForObjects('specs/*')],
        }),
        new iam.PolicyStatement({
          sid: 'ReleaseToHost',
          actions: ['ssm:SendCommand'],
          resources: [instanceArn, `arn:aws:ssm:${this.region}::document/AWS-RunShellScript`],
        }),
        // Releases of apps on Lambda (D43): a new revision, checked through `next`, then `live`.
        new iam.PolicyStatement({
          sid: 'ReleaseToLambda',
          actions: [
            'lambda:CreateWebFunctionRevision',
            'lambda:GetWebFunctionRevision',
            'lambda:GetWebFunctionEndpoint',
            'lambda:UpdateWebFunctionEndpoint',
          ],
          resources: projectFunctions,
        }),
        new iam.PolicyStatement({
          sid: 'CheckLambdaRelease',
          actions: ['lambda:InvokeWebFunctionEndpoint'],
          resources: [arn('lambda', `web-function/poof-proj-${stage}-*/endpoint/${LAMBDA_ENDPOINTS.next}`)],
        }),
        new iam.PolicyStatement({
          sid: 'ReadLambdaPackages',
          actions: ['s3:GetObject', 's3:GetObjectVersion'],
          resources: [code.arnForObjects('*')],
        }),
        // A new revision names the app's own role, which the project stack made.
        new iam.PolicyStatement({
          sid: 'PassProjectRoles',
          actions: ['iam:PassRole'],
          resources: [projectRoles],
          conditions: { StringEquals: { 'iam:PassedToService': 'lambda.amazonaws.com' } },
        }),
        new iam.PolicyStatement({
          sid: 'ReadReleaseResults',
          actions: ['ssm:GetCommandInvocation', 'ssm:ListCommandInvocations'],
          resources: ['*'],
        }),
        new iam.PolicyStatement({
          sid: 'ProjectParams',
          actions: ['ssm:GetParameter', 'ssm:GetParametersByPath', 'ssm:PutParameter'],
          resources: [projectParams],
        }),
        // Unpublish: the release records Poof writes per environment (outside the project stack).
        new iam.PolicyStatement({
          sid: 'DeleteReleaseRecords',
          actions: ['ssm:DeleteParameter', 'ssm:DeleteParameters'],
          resources: ['qa', 'prod'].map((env) => arn('ssm', `parameter/poof-projects/${stage}/*/${env}/release`)),
        }),
        new iam.PolicyStatement({
          sid: 'SetProjectSecrets',
          actions: ['secretsmanager:PutSecretValue', 'secretsmanager:DescribeSecret'],
          resources: [projectSecrets],
        }),
        new iam.PolicyStatement({
          sid: 'WatchProjectStacks',
          actions: ['cloudformation:DescribeStacks', 'cloudformation:DescribeStackEvents'],
          resources: [projectStacks],
        }),
        new iam.PolicyStatement({
          sid: 'PlatformReadOnly',
          effect: iam.Effect.DENY,
          actions: ['ssm:PutParameter', 'secretsmanager:PutSecretValue'],
          resources: [platformSecrets, platformParams],
        }),
      ],
    });

    // --- alarms: the host, and every released project environment from outside ---
    const ec2Metric = (metricName: string) =>
      new cloudwatch.Metric({
        namespace: 'AWS/EC2',
        metricName,
        dimensionsMap: { InstanceId: instance.instanceId },
        statistic: 'Maximum',
        period: Duration.minutes(1),
      });
    const alarm = (a: cloudwatch.Alarm, ...extra: cloudwatch.IAlarmAction[]) => {
      a.addAlarmAction(notify, ...extra);
      a.addOkAction(notify);
    };
    alarm(
      new cloudwatch.Alarm(this, 'HostInstanceCheck', {
        alarmName: `poof-${stage}-projects-host-instance-check`,
        alarmDescription: 'Projects host failed its instance status check; rebooting it',
        metric: ec2Metric('StatusCheckFailed_Instance'),
        threshold: 1,
        evaluationPeriods: 3,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      }),
      new cwActions.Ec2Action(cwActions.Ec2InstanceAction.REBOOT),
    );
    alarm(
      new cloudwatch.Alarm(this, 'HostSystemCheck', {
        alarmName: `poof-${stage}-projects-host-system-check`,
        alarmDescription: 'Projects host failed its system status check (AWS hardware); recovering it',
        metric: ec2Metric('StatusCheckFailed_System'),
        threshold: 1,
        evaluationPeriods: 2,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      }),
      new cwActions.Ec2Action(cwActions.Ec2InstanceAction.RECOVER),
    );

    const check = new lambda.Function(this, 'SiteCheck', {
      description: 'Poof: GET every released project environment through CloudFront, publish Poof/ProjectSitesHealthy',
      runtime: lambda.Runtime.NODEJS_24_X,
      handler: 'index.handler',
      architecture: lambda.Architecture.ARM_64,
      memorySize: 128,
      timeout: Duration.seconds(60),
      environment: { PREFIX: `/poof-projects/${stage}/`, STAGE: stage },
      logGroup: new logs.LogGroup(this, 'SiteCheckLogs', { retention: logs.RetentionDays.ONE_MONTH }),
      code: lambda.Code.fromInline(`
const { SSMClient, GetParametersByPathCommand } = require('@aws-sdk/client-ssm');
const { CloudWatchClient, PutMetricDataCommand } = require('@aws-sdk/client-cloudwatch');
const ssm = new SSMClient({}), cw = new CloudWatchClient({});
exports.handler = async () => {
  const p = {}; let NextToken;
  do {
    const r = await ssm.send(new GetParametersByPathCommand({ Path: process.env.PREFIX, Recursive: true, NextToken }));
    for (const x of r.Parameters ?? []) p[x.Name.slice(process.env.PREFIX.length)] = x.Value;
    NextToken = r.NextToken;
  } while (NextToken);
  const sites = [];
  for (const [name, url] of Object.entries(p)) {
    const m = name.match(/^([a-z0-9-]+)\\/(qa|prod)\\/url$/);
    if (!m || !p[m[1] + '/' + m[2] + '/release']) continue; // only released environments
    let health = '/';
    try { health = JSON.parse(p[m[1] + '/spec']).services[0].health || '/'; } catch {}
    sites.push({ site: m[1] + '.' + m[2], url: url + health });
  }
  let healthy = 1;
  for (const s of sites) {
    let ok = 0, detail = '';
    try { const res = await fetch(s.url, { signal: AbortSignal.timeout(10000) }); ok = res.ok ? 1 : 0; detail = String(res.status); }
    catch (e) { detail = String(e); }
    if (!ok) healthy = 0;
    console.log(JSON.stringify({ site: s.site, healthy: ok, detail }));
  }
  await cw.send(new PutMetricDataCommand({ Namespace: '${NAMESPACE}', MetricData: [
    { MetricName: 'ProjectSitesHealthy', Dimensions: [{ Name: 'Stage', Value: process.env.STAGE }], Value: healthy, Unit: 'Count' },
  ]}));
};`),
    });
    check.addToRolePolicy(
      new iam.PolicyStatement({ actions: ['ssm:GetParametersByPath'], resources: [arn('ssm', `parameter/poof-projects/${stage}`), projectParams] }),
    );
    check.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['cloudwatch:PutMetricData'],
        resources: ['*'],
        conditions: { StringEquals: { 'cloudwatch:namespace': NAMESPACE } },
      }),
    );
    new events.Rule(this, 'SiteCheckSchedule', {
      description: 'Poof project site checks every 5 minutes',
      schedule: events.Schedule.rate(Duration.minutes(5)),
      targets: [new targets.LambdaFunction(check, { retryAttempts: 0 })],
    });
    alarm(
      new cloudwatch.Alarm(this, 'ProjectSiteDown', {
        alarmName: `poof-${stage}-project-site-down`,
        alarmDescription: 'A released project environment failed its health check twice in a row; the check log says which',
        metric: new cloudwatch.Metric({
          namespace: NAMESPACE,
          metricName: 'ProjectSitesHealthy',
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

    // --- parameters: the per-project stacks, the host and Poof's API read these ---
    const values: Record<string, string> = {
      'origin-domain': originHost,
      bundle: bundle.s3ObjectUrl,
      registry: `${this.account}.dkr.ecr.${this.region}.amazonaws.com`,
      'artifacts-bucket': artifacts.bucketName,
      'backups-bucket': backups.bucketName,
      'host-instance-id': instance.instanceId,
      'code-bucket': code.bucketName,
      'lambda-oac-id': oac.attrId,
      'viewer-host-function-arn': viewerHost.functionArn,
    };
    for (const [name, value] of Object.entries(values)) {
      new ssm.StringParameter(this, `Param-${name}`, { parameterName: `${params}/${name}`, stringValue: value });
    }

    new CfnOutput(this, 'ProjectsHostInstanceId', { value: instance.instanceId });
  }
}

/** What the build job needs to package an app for Lambda: the packer and the bundled startup shim. */
function lambdaKitDir(): string {
  const src = fileURLToPath(new URL('../../lambda-runtime', import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), 'poof-lambda-kit-'));
  buildSync({
    entryPoints: [join(src, 'shim.mjs')],
    outfile: join(dir, 'index.js'),
    bundle: true,
    platform: 'node',
    target: 'node24',
    format: 'cjs',
    minify: true,
    logLevel: 'error',
    nodePaths: [fileURLToPath(new URL('../node_modules', import.meta.url)), fileURLToPath(new URL('../../../node_modules', import.meta.url))],
  });
  copyFileSync(join(src, 'pack.mjs'), join(dir, 'pack.mjs'));
  return dir;
}

/** A systemd service running one `poof-projects` command. */
function unit(name: string, description: string, command: string, opts: { oneshot?: boolean; wantedBy?: string } = {}) {
  return [
    `cat > /etc/systemd/system/${name}.service <<'UNIT'
[Unit]
Description=${description}
After=docker.service network-online.target
Requires=docker.service
Wants=network-online.target
[Service]
Type=oneshot
${opts.oneshot ? 'RemainAfterExit=yes\n' : ''}ExecStart=/usr/local/bin/poof-projects ${command}
TimeoutStartSec=900
${opts.wantedBy ? `[Install]\nWantedBy=${opts.wantedBy}\n` : ''}UNIT`,
  ];
}

function timer(name: string, description: string, schedule: string) {
  return [
    `cat > /etc/systemd/system/${name}.timer <<'UNIT'
[Unit]
Description=${description}
[Timer]
${schedule}
[Install]
WantedBy=timers.target
UNIT`,
  ];
}

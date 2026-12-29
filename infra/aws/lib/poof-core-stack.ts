import { CfnOutput, Duration, RemovalPolicy, SecretValue, Stack, Tags, type StackProps } from 'aws-cdk-lib';
import * as agentcore from 'aws-cdk-lib/aws-bedrockagentcore';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as s3 from 'aws-cdk-lib/aws-s3';
import type { Construct } from 'constructs';
import { controlPolicyName, projectLogGroupName } from '../../projects/lib/names.js';
import { GithubDeploy } from './github-deploy.js';
import { PoofHost } from './host.js';
import { PoofMonitoring } from './monitoring.js';
import { HostSnapshots } from './snapshots.js';

export interface PoofCoreStackProps extends StackProps {
  /** dev now; prod becomes a second AWS project at the hosted phase (D13). */
  stage: 'dev' | 'prod';
  /** Tag of the factory worker image in ECR. The runtime is created only once an image exists. */
  factoryImageTag?: string;
  /** The EC2 host (D34); omitted in tests that don't need it. */
  host?: { amiId?: string };
  /** GitHub Actions deploy role (D35); omitted in tests that don't need it. */
  githubDeploy?: { repo: string; branch: string; ownerId: string; repoId: string };
  /** The projects platform stack (D37) exists: attach its control policy to Poof's host role. */
  projects?: boolean;
}

/**
 * Phase 0 foundations (docs/SYSTEM_DESIGN.md §3, §8.5):
 * - artifacts bucket (run transcripts, QA reports, large event payloads)
 * - ECR repository for the factory worker image
 * - the IAM execution role AgentCore Runtime assumes for factory/orchestrator sessions
 * The AgentCore runtimes themselves are added in phase 1, once the worker image exists.
 */
export class PoofCoreStack extends Stack {
  readonly artifacts: s3.Bucket;
  readonly factoryRepo: ecr.Repository;
  readonly runtimeRole: iam.Role;
  readonly claudeToken: secretsmanager.Secret;
  /** Set when the factory runtime is deployed. */
  factoryRuntimeArn?: string;
  factoryRuntimeId?: string;

  constructor(scope: Construct, id: string, props: PoofCoreStackProps) {
    super(scope, id, props);
    const { stage } = props;
    const ephemeral = stage === 'dev';
    Tags.of(this).add('project', 'poof');
    Tags.of(this).add('stage', stage);

    this.artifacts = new s3.Bucket(this, 'Artifacts', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      lifecycleRules: [{ id: 'expire-runs', prefix: 'runs/', expiration: Duration.days(90) }],
      removalPolicy: ephemeral ? RemovalPolicy.DESTROY : RemovalPolicy.RETAIN,
      autoDeleteObjects: ephemeral,
    });

    this.factoryRepo = new ecr.Repository(this, 'FactoryRepo', {
      repositoryName: `poof-factory-${stage}`,
      imageScanOnPush: true,
      imageTagMutability: ecr.TagMutability.IMMUTABLE,
      lifecycleRules: [{ description: 'keep the last 10 images', maxImageCount: 10 }],
      removalPolicy: ephemeral ? RemovalPolicy.DESTROY : RemovalPolicy.RETAIN,
      emptyOnDelete: ephemeral,
    });

    // Trust: only AgentCore, only for runtimes in this account and Region (confused-deputy guard).
    this.runtimeRole = new iam.Role(this, 'AgentRuntimeRole', {
      roleName: `poof-agent-runtime-${stage}`,
      description: 'Execution role for Poof AgentCore Runtime sessions (factory worker, chat orchestrator)',
      assumedBy: new iam.ServicePrincipal('bedrock-agentcore.amazonaws.com', {
        conditions: {
          StringEquals: { 'aws:SourceAccount': this.account },
          ArnLike: { 'aws:SourceArn': `arn:aws:bedrock-agentcore:${this.region}:${this.account}:*` },
        },
      }),
    });

    this.factoryRepo.grantPull(this.runtimeRole);

    this.runtimeRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'Logs',
        actions: ['logs:CreateLogGroup', 'logs:CreateLogStream', 'logs:PutLogEvents', 'logs:DescribeLogStreams'],
        resources: [`arn:aws:logs:${this.region}:${this.account}:log-group:/aws/bedrock-agentcore/runtimes/*`],
      }),
    );
    this.runtimeRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'Observability',
        actions: ['xray:PutTraceSegments', 'xray:PutTelemetryRecords', 'cloudwatch:PutMetricData'],
        resources: ['*'],
      }),
    );

    // Claude on Bedrock via EU cross-Region inference profiles (D19, D22). An eu.* profile
    // routes to foundation models in several EU Regions, hence the Region wildcard there.
    this.runtimeRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'BedrockClaude',
        actions: ['bedrock:InvokeModel', 'bedrock:InvokeModelWithResponseStream'],
        resources: [
          `arn:aws:bedrock:${this.region}:${this.account}:inference-profile/eu.anthropic.*`,
          'arn:aws:bedrock:*::foundation-model/anthropic.*',
        ],
      }),
    );

    // AgentCore Identity token vault: the Claude token and other credentials (§4.5, §8.2).
    this.runtimeRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'AgentCoreIdentity',
        actions: [
          'bedrock-agentcore:GetWorkloadAccessToken',
          'bedrock-agentcore:GetWorkloadAccessTokenForJWT',
          'bedrock-agentcore:GetWorkloadAccessTokenForUserId',
          'bedrock-agentcore:GetResourceApiKey',
          'bedrock-agentcore:GetResourceOauth2Token',
        ],
        resources: [`arn:aws:bedrock-agentcore:${this.region}:${this.account}:*`],
      }),
    );

    // Run artifacts. Per-session scoping with aws:AgentCoreRuntimeSourceSid comes in phase 1.
    this.artifacts.grantReadWrite(this.runtimeRole, 'runs/*');

    // The owner's Claude subscription token (§4.5). Created with a placeholder; the owner sets the
    // real value from Poof → Settings (PutSecretValue). Only the runtime role can read it.
    this.claudeToken = new secretsmanager.Secret(this, 'ClaudeToken', {
      secretName: `poof/${stage}/claude-oauth-token`,
      description: 'Claude subscription token (claude setup-token) used by the Poof factory worker',
      secretStringValue: SecretValue.unsafePlainText('{"unset":true}'),
      removalPolicy: ephemeral ? RemovalPolicy.DESTROY : RemovalPolicy.RETAIN,
    });
    this.claudeToken.grantRead(this.runtimeRole);
    // Agent connections (Settings → Connections): one secret per connection, created by the
    // Poof API under poof/<stage>/agents/. The runtime may read them, never write or list.
    this.runtimeRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ReadAgentConnectionSecrets',
        actions: ['secretsmanager:GetSecretValue', 'secretsmanager:DescribeSecret'],
        resources: [`arn:aws:secretsmanager:${this.region}:${this.account}:secret:poof/${stage}/agents/*`],
      }),
    );

    if (props.factoryImageTag) {
      // Phase 1: the factory worker on AgentCore Runtime (§4.2). HTTP protocol: /ping + /invocations (SSE).
      // Inbound auth is IAM (SigV4, no JWT authorizer): only principals in this account can invoke it.
      // PUBLIC network mode for the dev POC: the worker needs outbound internet (GitHub, Anthropic, npm).
      const runtime = new agentcore.CfnRuntime(this, 'FactoryRuntime', {
        agentRuntimeName: `poof_factory_${stage}`,
        description: 'Poof factory worker: Claude Code via the Agent SDK, one microVM per run phase',
        roleArn: this.runtimeRole.roleArn,
        agentRuntimeArtifact: {
          containerConfiguration: { containerUri: `${this.factoryRepo.repositoryUri}:${props.factoryImageTag}` },
        },
        networkConfiguration: { networkMode: 'PUBLIC' },
        protocolConfiguration: 'HTTP',
        lifecycleConfiguration: { idleRuntimeSessionTimeout: 900, maxLifetime: 7200 },
        environmentVariables: {
          // Non-secret configuration only. Credentials come from Secrets Manager, by the
          // secret id each invocation names (the agent connection).
          WORKSPACE_DIR: '/tmp/poof-work',
        },
      });
      runtime.node.addDependency(this.runtimeRole);
      const endpoint = new agentcore.CfnRuntimeEndpoint(this, 'FactoryEndpoint', {
        agentRuntimeId: runtime.attrAgentRuntimeId,
        agentRuntimeVersion: runtime.attrAgentRuntimeVersion,
        name: 'live',
        description: 'Always points at the latest factory runtime version',
      });
      this.factoryRuntimeArn = runtime.attrAgentRuntimeArn;
      this.factoryRuntimeId = runtime.attrAgentRuntimeId;
      new CfnOutput(this, 'FactoryRuntimeArn', { value: runtime.attrAgentRuntimeArn });
      new CfnOutput(this, 'FactoryEndpointName', { value: endpoint.name });
    }

    // AWS permissions of the hosted Poof API (D34: the EC2 host's role). Least privilege: Poof's
    // own agent secrets, invoking the factory runtime, and the Bedrock status check.
    const agentSecrets = `arn:aws:secretsmanager:${this.region}:${this.account}:secret:poof/${stage}/agents/*`;
    const grantApi = (principal: iam.IGrantable) => {
      const statements = [
        new iam.PolicyStatement({
          sid: 'ManageAgentConnectionSecrets',
          actions: [
            'secretsmanager:CreateSecret',
            'secretsmanager:PutSecretValue',
            'secretsmanager:GetSecretValue',
            'secretsmanager:DescribeSecret',
            'secretsmanager:DeleteSecret',
            'secretsmanager:TagResource',
          ],
          resources: [agentSecrets],
        }),
        new iam.PolicyStatement({
          sid: 'LegacyClaudeTokenSecret',
          actions: ['secretsmanager:GetSecretValue', 'secretsmanager:DescribeSecret', 'secretsmanager:PutSecretValue'],
          resources: [this.claudeToken.secretArn],
        }),
        new iam.PolicyStatement({
          sid: 'InvokeFactoryRuntime',
          actions: ['bedrock-agentcore:InvokeAgentRuntime'],
          resources: [`arn:aws:bedrock-agentcore:${this.region}:${this.account}:runtime/poof_factory_${stage}-*`],
        }),
        new iam.PolicyStatement({
          sid: 'BedrockChatCheck',
          actions: ['bedrock:InvokeModel'],
          resources: [
            `arn:aws:bedrock:${this.region}:${this.account}:inference-profile/eu.anthropic.*`,
            'arn:aws:bedrock:*::foundation-model/anthropic.*',
          ],
        }),
      ];
      for (const st of statements) principal.grantPrincipal.addToPrincipalPolicy(st);
      // Publish (D37): run project builds and applies, release to the projects host, set project
      // secrets. Defined in the projects stack (it knows the resources); attached here by name.
      if (props.projects && principal instanceof iam.Role) {
        principal.addManagedPolicy(iam.ManagedPolicy.fromManagedPolicyName(this, 'ProjectsControl', controlPolicyName(stage)));
      }
    };

    let host: PoofHost | undefined;
    if (props.host) {
      host = new PoofHost(this, 'Host', {
        stage,
        grantApi,
        factoryRuntimeArn: this.factoryRuntimeArn,
        amiId: props.host.amiId,
      });
    }

    const monitoring = new PoofMonitoring(this, 'Monitoring', {
      stage,
      factoryRuntime:
        this.factoryRuntimeArn && this.factoryRuntimeId ? { arn: this.factoryRuntimeArn, id: this.factoryRuntimeId } : undefined,
      host: host ? { instanceId: host.instance.instanceId, url: `https://${host.distribution.distributionDomainName}`, logGroup: host.logGroup } : undefined,
      projectLogs: props.projects ? projectLogGroupName(stage) : undefined,
    });
    // Hourly snapshots of every tagged host: Poof's and the projects host (D37 step 3b).
    if (host) new HostSnapshots(this, 'Snapshots', { stage, alerts: monitoring.topic });

    if (props.githubDeploy) {
      new GithubDeploy(this, 'GithubDeploy', { stage, ...props.githubDeploy, hostInstanceArn: host?.instanceArn });
    }

    new CfnOutput(this, 'ClaudeTokenSecretArn', { value: this.claudeToken.secretArn });
    new CfnOutput(this, 'ArtifactsBucketName', { value: this.artifacts.bucketName });
    new CfnOutput(this, 'FactoryRepoUri', { value: this.factoryRepo.repositoryUri });
    new CfnOutput(this, 'AgentRuntimeRoleArn', { value: this.runtimeRole.roleArn });
  }
}

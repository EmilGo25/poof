import { CfnOutput, Duration, RemovalPolicy, Stack, Tags, type StackProps } from 'aws-cdk-lib';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as s3 from 'aws-cdk-lib/aws-s3';
import type { Construct } from 'constructs';

export interface PoofCoreStackProps extends StackProps {
  /** dev now; prod becomes a second AWS project at the hosted phase (D13). */
  stage: 'dev' | 'prod';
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

    new CfnOutput(this, 'ArtifactsBucketName', { value: this.artifacts.bucketName });
    new CfnOutput(this, 'FactoryRepoUri', { value: this.factoryRepo.repositoryUri });
    new CfnOutput(this, 'AgentRuntimeRoleArn', { value: this.runtimeRole.roleArn });
  }
}

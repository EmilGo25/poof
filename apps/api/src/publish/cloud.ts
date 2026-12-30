import {
  CloudFormationClient,
  DescribeStacksCommand,
} from '@aws-sdk/client-cloudformation';
import {
  CloudWatchLogsClient,
  FilterLogEventsCommand,
  GetLogEventsCommand,
} from '@aws-sdk/client-cloudwatch-logs';
import {
  BatchGetBuildsCommand,
  CodeBuildClient,
  StartBuildCommand,
} from '@aws-sdk/client-codebuild';
import {
  CreateWebFunctionRevisionCommand,
  GetWebFunctionEndpointCommand,
  GetWebFunctionRevisionCommand,
  LambdaWebClient,
  UpdateWebFunctionEndpointCommand,
} from '@aws-sdk/client-lambda-web';
import { HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import {
  DescribeSecretCommand,
  PutSecretValueCommand,
  SecretsManagerClient,
} from '@aws-sdk/client-secrets-manager';
import {
  DeleteParametersCommand,
  GetCommandInvocationCommand,
  GetParameterCommand,
  PutParameterCommand,
  SendCommandCommand,
  SSMClient,
} from '@aws-sdk/client-ssm';
import { Inject, Injectable } from '@nestjs/common';
import { secretNames, type DeployEnv, type DeployRuntime, type DeploySpec } from '@poof/manifest';
import {
  applyProjectName,
  buildProjectName,
  LAMBDA_ENDPOINTS,
  LAMBDA_RUNTIME,
  lambdaCodeKey,
  lambdaFunctionName,
  lambdaLogGroupName,
  platformParamPrefix,
  projectSecretPrefix,
  projectStackName,
  releaseParam,
} from '@poof/manifest/aws-names';
import { SignatureV4 } from '@smithy/signature-v4';
import { createHash, createHmac } from 'node:crypto';
import { CONFIG, type PoofConfig } from '../config/config.js';
import type { LambdaCloud, LambdaEndpoint } from './lambda-release.js';

const withoutEmpty = (env: Record<string, string>) =>
  Object.fromEntries(Object.entries(env).filter(([, v]) => v !== ''));

export type JobStatus = 'running' | 'succeeded' | 'failed';

/**
 * Everything Publish does in AWS (D37), behind one interface so the orchestrator can be tested
 * with a fake. It plays the AwsTarget role from §4.3. Permissions come from the
 * poof-projects-control policy on Poof's host role; nothing here can create infrastructure
 * directly: stacks are applied by the apply CodeBuild job through its restricted role.
 */
export interface ProjectsCloud extends LambdaCloud {
  putObject(key: string, body: Uint8Array | string): Promise<void>;
  startApply(
    action: 'diff' | 'deploy' | 'destroy',
    specKey: string,
    poofCommit: string,
  ): Promise<string>;
  startBuild(o: {
    project: string;
    tag: string;
    dockerfile: string;
    context: string;
    sourceKey: string;
    /** lambda: a package in the code bucket instead of an image in ECR (D43). */
    runtime: DeployRuntime;
  }): Promise<string>;
  job(id: string): Promise<JobStatus>;
  /** The job's log (last ~1 MB), for the Publish page. */
  jobLog(id: string): Promise<string>;
  stackOutputs(project: string): Promise<Record<string, string>>;
  release(project: string, env: 'qa' | 'prod', tag: string): Promise<string>;
  command(
    id: string,
  ): Promise<{ status: JobStatus; stdout: string; stderr: string }>;
  recordRelease(
    project: string,
    env: 'qa' | 'prod',
    tag: string,
  ): Promise<void>;
  putSecret(project: string, name: string, value: string): Promise<void>;
  /** Unpublish: the final dump of the project's databases to the backups bucket (SSM command id). */
  backupProject(project: string): Promise<string>;
  /** Unpublish: removes the project's routes, containers, networks and data from the host (SSM command id). */
  removeProject(project: string): Promise<string>;
  /** Unpublish: deletes the per-env release records, which live outside the project stack. */
  deleteReleaseRecords(project: string): Promise<void>;
  /** Of these names under the project's secret prefix, the ones that still exist (scheduled deletions included). */
  remainingSecrets(project: string, names: string[]): Promise<string[]>;
}

export const PROJECTS_CLOUD = Symbol('PROJECTS_CLOUD');

@Injectable()
export class AwsProjectsCloud implements ProjectsCloud {
  private readonly region: string;
  private readonly stage: string;
  private readonly codebuild: CodeBuildClient;
  private readonly logs: CloudWatchLogsClient;
  private readonly s3: S3Client;
  private readonly ssm: SSMClient;
  private readonly cfn: CloudFormationClient;
  private readonly secrets: SecretsManagerClient;
  private readonly lambda: LambdaWebClient;
  private readonly params = new Map<string, string>();

  constructor(@Inject(CONFIG) config: PoofConfig) {
    this.region = config.awsRegion;
    this.stage = config.stage;
    const c = { region: this.region };
    this.codebuild = new CodeBuildClient(c);
    this.logs = new CloudWatchLogsClient(c);
    this.s3 = new S3Client(c);
    this.ssm = new SSMClient(c);
    this.cfn = new CloudFormationClient(c);
    this.secrets = new SecretsManagerClient(c);
    this.lambda = new LambdaWebClient(c);
  }

  /** A projects platform parameter (bucket names, host id); cached, they don't change. */
  private async platform(name: string): Promise<string> {
    const hit = this.params.get(name);
    if (hit) return hit;
    const r = await this.ssm.send(
      new GetParameterCommand({
        Name: `${platformParamPrefix(this.stage)}/${name}`,
      }),
    );
    const v = r.Parameter?.Value;
    if (!v)
      throw new Error(
        `projects platform parameter ${name} is missing (is PoofProjects-${this.stage} deployed?)`,
      );
    this.params.set(name, v);
    return v;
  }

  async putObject(key: string, body: Uint8Array | string): Promise<void> {
    await this.s3.send(
      new PutObjectCommand({
        Bucket: await this.platform('artifacts-bucket'),
        Key: key,
        Body: body,
      }),
    );
  }

  async startApply(
    action: 'diff' | 'deploy' | 'destroy',
    specKey: string,
    poofCommit: string,
  ): Promise<string> {
    const r = await this.codebuild.send(
      new StartBuildCommand({
        projectName: applyProjectName(this.stage),
        environmentVariablesOverride: [
          { name: 'ACTION', value: action, type: 'PLAINTEXT' },
          { name: 'SPEC_KEY', value: specKey, type: 'PLAINTEXT' },
          { name: 'POOF_COMMIT', value: poofCommit, type: 'PLAINTEXT' },
        ],
      }),
    );
    return r.build!.id!;
  }

  async startBuild(o: {
    project: string;
    tag: string;
    dockerfile: string;
    context: string;
    sourceKey: string;
    /** lambda: a package in the code bucket instead of an image in ECR (D43). */
    runtime: DeployRuntime;
  }): Promise<string> {
    const r = await this.codebuild.send(
      new StartBuildCommand({
        projectName: buildProjectName(this.stage),
        sourceTypeOverride: 'S3',
        sourceLocationOverride: `${await this.platform('artifacts-bucket')}/${o.sourceKey}`,
        environmentVariablesOverride: [
          { name: 'PROJECT', value: o.project, type: 'PLAINTEXT' },
          { name: 'TAG', value: o.tag, type: 'PLAINTEXT' },
          { name: 'DOCKERFILE', value: o.dockerfile, type: 'PLAINTEXT' },
          { name: 'CONTEXT', value: o.context, type: 'PLAINTEXT' },
          { name: 'RUNTIME', value: o.runtime, type: 'PLAINTEXT' },
        ],
      }),
    );
    return r.build!.id!;
  }

  async job(id: string): Promise<JobStatus> {
    const r = await this.codebuild.send(
      new BatchGetBuildsCommand({ ids: [id] }),
    );
    const s = r.builds?.[0]?.buildStatus;
    if (s === 'SUCCEEDED') return 'succeeded';
    if (s === 'IN_PROGRESS' || !s) return 'running';
    return 'failed';
  }

  async jobLog(id: string): Promise<string> {
    const r = await this.codebuild.send(
      new BatchGetBuildsCommand({ ids: [id] }),
    );
    const l = r.builds?.[0]?.logs;
    if (!l?.groupName || !l.streamName) return '';
    const lines: string[] = [];
    let token: string | undefined;
    let size = 0;
    for (let i = 0; i < 20; i++) {
      const page = await this.logs.send(
        new GetLogEventsCommand({
          logGroupName: l.groupName,
          logStreamName: l.streamName,
          startFromHead: true,
          nextToken: token,
        }),
      );
      for (const e of page.events ?? []) {
        lines.push(e.message ?? '');
        size += (e.message ?? '').length;
      }
      if (
        !page.nextForwardToken ||
        page.nextForwardToken === token ||
        size > 1_000_000
      )
        break;
      token = page.nextForwardToken;
    }
    return lines.join('');
  }

  async stackOutputs(project: string): Promise<Record<string, string>> {
    const r = await this.cfn.send(
      new DescribeStacksCommand({
        StackName: projectStackName(this.stage, project),
      }),
    );
    return Object.fromEntries(
      (r.Stacks?.[0]?.Outputs ?? []).map((o) => [o.OutputKey!, o.OutputValue!]),
    );
  }

  // ---------- apps on Lambda (D43) ----------

  async createRevision({ project, env, tag, spec }: { project: string; env: DeployEnv; tag: string; spec: DeploySpec }): Promise<string> {
    const code = { Bucket: await this.platform('code-bucket'), Key: lambdaCodeKey(project, tag) };
    const { VersionId } = await this.s3.send(new HeadObjectCommand(code));
    const role = (await this.stackOutputs(project))[env === 'qa' ? 'QaRoleArn' : 'ProdRoleArn'];
    if (!role) throw new Error(`the ${env} role is missing from the project stack's outputs`);
    const r = await this.lambda.send(
      new CreateWebFunctionRevisionCommand({
        functionName: lambdaFunctionName(this.stage, project, env),
        description: tag,
        buildConfig: {
          codeConfig: { s3Object: { bucket: code.Bucket, key: code.Key, versionId: VersionId } },
          runtimeConfig: { runtime: LAMBDA_RUNTIME },
        },
        serviceConfig: {
          executionRoleArn: role,
          timeoutSeconds: 60, // as CloudFront waits
          // Lambda rejects the whole request if any value is empty, as POOF_SECRETS is for an app
          // without secrets. The startup shim treats a missing one the same.
          environmentVariables: withoutEmpty({
            ...spec.services[0].env,
            POOF_ENV: env,
            POOF_PROJECT: project,
            POOF_RELEASE: tag,
            // Names, not values: a revision's env vars are readable in plain text.
            POOF_SECRET_PREFIX: projectSecretPrefix(this.stage, project),
            POOF_SECRETS: secretNames(spec).join(','),
          }),
          telemetryConfig: { loggingConfig: { logGroup: lambdaLogGroupName(this.stage, project, env) } },
        },
      }),
    );
    return r.revisionId!;
  }

  async revision(project: string, env: DeployEnv, id: string) {
    const r = await this.lambda.send(
      new GetWebFunctionRevisionCommand({ functionName: lambdaFunctionName(this.stage, project, env), revisionId: id }),
    );
    const status: JobStatus = r.state === 'Active' ? 'succeeded' : r.state === 'Failed' ? 'failed' : 'running';
    const why = r.errors?.map((e) => e.errorMessage).filter(Boolean).join('; ');
    return { status, detail: why || r.stateReason || String(r.state) };
  }

  private getEndpoint(project: string, env: DeployEnv, name: LambdaEndpoint) {
    return this.lambda.send(
      new GetWebFunctionEndpointCommand({
        functionName: lambdaFunctionName(this.stage, project, env),
        endpointName: LAMBDA_ENDPOINTS[name],
      }),
    );
  }

  async endpoint(project: string, env: DeployEnv, name: LambdaEndpoint, revisionId: string) {
    const e = await this.getEndpoint(project, env, name);
    const detail = e.updateStatusReason || e.stateReason || String(e.updateStatus ?? e.state);
    if (e.state === 'Pending' || e.updateStatus === 'InProgress') return { status: 'running' as const, detail };
    if (e.state === 'Failed' || e.updateStatus === 'Failed') return { status: 'failed' as const, detail };
    const there = e.revisionWeights?.length === 1 && e.revisionWeights[0].revisionId === revisionId;
    return { status: there ? ('succeeded' as const) : ('other' as const), detail };
  }

  async pointEndpoint(project: string, env: DeployEnv, name: LambdaEndpoint, revisionId: string): Promise<void> {
    await this.lambda.send(
      new UpdateWebFunctionEndpointCommand({
        functionName: lambdaFunctionName(this.stage, project, env),
        endpointName: LAMBDA_ENDPOINTS[name],
        revisionWeights: [{ revisionId, weight: 100 }],
      }),
    );
  }

  async probeNext(project: string, env: DeployEnv, path: string) {
    try {
      const { domainName } = await this.getEndpoint(project, env, 'next');
      const url = new URL(path, `https://${domainName}`);
      const signer = new SignatureV4({ service: 'lambda', region: this.region, credentials: this.lambda.config.credentials, sha256: Sha256 });
      const { headers } = await signer.sign({
        method: 'GET',
        protocol: 'https:',
        hostname: url.hostname,
        path: url.pathname,
        query: Object.fromEntries(url.searchParams),
        headers: { host: url.hostname, 'x-amz-content-sha256': 'UNSIGNED-PAYLOAD' },
      });
      const res = await fetch(url, { headers, redirect: 'manual', signal: AbortSignal.timeout(20_000) });
      return { ok: res.status < 400, detail: `${res.status} from ${url.pathname}` };
    } catch (e) {
      return { ok: false, detail: (e as Error).message };
    }
  }

  async lambdaLog(project: string, env: DeployEnv, from: Date): Promise<string> {
    const r = await this.logs.send(
      new FilterLogEventsCommand({ logGroupName: lambdaLogGroupName(this.stage, project, env), startTime: from.getTime(), limit: 200 }),
    );
    return (r.events ?? []).map((e) => e.message?.trimEnd() ?? '').join('\n');
  }

  // ---------- apps on the projects host ----------

  release(project: string, env: 'qa' | 'prod', tag: string): Promise<string> {
    return this.host(`release ${project} ${env}`, `release ${project} ${env} ${tag}`);
  }

  backupProject(project: string): Promise<string> {
    return this.host(`final backup ${project}`, `backup ${project}`);
  }

  // `release <project> --remove`: the host only accepts the command names in its user data (remove.sh).
  removeProject(project: string): Promise<string> {
    return this.host(`unpublish ${project}`, `release ${project} --remove`);
  }

  /** Runs `poof-projects <args>` on the projects host. Arguments are validated by the caller and again by the scripts; no shell metacharacters reach here. */
  private async host(comment: string, args: string): Promise<string> {
    const r = await this.ssm.send(
      new SendCommandCommand({
        InstanceIds: [await this.platform('host-instance-id')],
        DocumentName: 'AWS-RunShellScript',
        Comment: `poof ${comment}`,
        TimeoutSeconds: 900,
        Parameters: {
          commands: [`/usr/local/bin/poof-projects ${args}`],
          executionTimeout: ['900'],
        },
      }),
    );
    return r.Command!.CommandId!;
  }

  async command(
    id: string,
  ): Promise<{ status: JobStatus; stdout: string; stderr: string }> {
    try {
      const r = await this.ssm.send(
        new GetCommandInvocationCommand({
          CommandId: id,
          InstanceId: await this.platform('host-instance-id'),
        }),
      );
      const s = r.Status;
      const status: JobStatus =
        s === 'Success'
          ? 'succeeded'
          : s === 'Pending' || s === 'InProgress' || s === 'Delayed'
            ? 'running'
            : 'failed';
      return {
        status,
        stdout: r.StandardOutputContent ?? '',
        stderr: r.StandardErrorContent ?? '',
      };
    } catch (e) {
      // Right after SendCommand the invocation may not exist yet.
      if ((e as { name?: string }).name === 'InvocationDoesNotExist')
        return { status: 'running', stdout: '', stderr: '' };
      throw e;
    }
  }

  async recordRelease(
    project: string,
    env: 'qa' | 'prod',
    tag: string,
  ): Promise<void> {
    await this.ssm.send(
      new PutParameterCommand({
        Name: releaseParam(this.stage, project, env),
        Value: tag,
        Type: 'String',
        Overwrite: true,
      }),
    );
  }

  async deleteReleaseRecords(project: string): Promise<void> {
    // Missing names are reported in InvalidParameters, not as an error.
    await this.ssm.send(
      new DeleteParametersCommand({
        Names: [releaseParam(this.stage, project, 'qa'), releaseParam(this.stage, project, 'prod')],
      }),
    );
  }

  async remainingSecrets(project: string, names: string[]): Promise<string[]> {
    const left: string[] = [];
    for (const name of names) {
      try {
        await this.secrets.send(
          new DescribeSecretCommand({ SecretId: `${projectSecretPrefix(this.stage, project)}/${name}` }),
        );
        left.push(name);
      } catch (e) {
        if ((e as { name?: string }).name !== 'ResourceNotFoundException') throw e;
      }
    }
    return left;
  }

  async putSecret(project: string, name: string, value: string): Promise<void> {
    await this.secrets.send(
      new PutSecretValueCommand({
        SecretId: `${projectSecretPrefix(this.stage, project)}/${name}`,
        SecretString: value,
      }),
    );
  }
}

/** SHA-256 for the request signer, from Node's own crypto. */
class Sha256 {
  private hash;
  constructor(private readonly secret?: string | ArrayBuffer | ArrayBufferView) {
    this.hash = this.create();
  }
  private create() {
    if (this.secret === undefined) return createHash('sha256');
    const s = this.secret;
    const key = typeof s === 'string' ? s : ArrayBuffer.isView(s) ? new Uint8Array(s.buffer, s.byteOffset, s.byteLength) : new Uint8Array(s);
    return createHmac('sha256', key);
  }
  update(data: Uint8Array | string): void {
    this.hash.update(data);
  }
  async digest(): Promise<Uint8Array> {
    return new Uint8Array(this.hash.digest());
  }
  reset(): void {
    this.hash = this.create();
  }
}

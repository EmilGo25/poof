import {
  CloudFormationClient,
  DescribeStacksCommand,
} from '@aws-sdk/client-cloudformation';
import {
  CloudWatchLogsClient,
  GetLogEventsCommand,
} from '@aws-sdk/client-cloudwatch-logs';
import {
  BatchGetBuildsCommand,
  CodeBuildClient,
  StartBuildCommand,
} from '@aws-sdk/client-codebuild';
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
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
import {
  applyProjectName,
  buildProjectName,
  platformParamPrefix,
  projectSecretPrefix,
  projectStackName,
  releaseParam,
} from '@poof/manifest/aws-names';
import { CONFIG, type PoofConfig } from '../config/config.js';

export type JobStatus = 'running' | 'succeeded' | 'failed';

/**
 * Everything Publish does in AWS (D37), behind one interface so the orchestrator can be tested
 * with a fake. It plays the AwsTarget role from §4.3. Permissions come from the
 * poof-projects-control policy on Poof's host role; nothing here can create infrastructure
 * directly: stacks are applied by the apply CodeBuild job through its restricted role.
 */
export interface ProjectsCloud {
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

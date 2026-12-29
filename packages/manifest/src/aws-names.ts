/**
 * AWS names for Publish (D37), shared by the per-project stacks (infra/projects), the projects
 * platform stack (infra/aws), the projects host scripts and Poof's API. Changing one is a
 * migration, not a rename.
 */
export const REGION = 'eu-north-1';

export const projectStackName = (stage: string, project: string) => `PoofProject-${stage}-${project}`;
export const projectRepoName = (stage: string, project: string) => `poof-proj-${stage}-${project}`;

/** Secrets Manager: `poof-projects/<stage>/<project>/<NAME>`, and per environment for Poof-made ones. */
export const projectSecretPrefix = (stage: string, project: string) => `poof-projects/${stage}/${project}`;
/**
 * What a QA secret (`.../<project>/qa/<NAME>`) holds until the owner sets it. The projects host then
 * uses the shared value (D41); infra/projects-host/lib.sh has the same text.
 */
export const QA_SECRET_UNSET = 'poof:not-set';
/** SSM: `/poof-projects/<stage>/<project>/...` */
export const projectParamPrefix = (stage: string, project: string) => `/poof-projects/${stage}/${project}`;

/** Written by the projects platform stack (infra/aws/lib/projects-platform.ts). */
export const platformParamPrefix = (stage: string) => `/poof-projects/${stage}/platform`;
export const platformOriginDomainParam = (stage: string) => `${platformParamPrefix(stage)}/origin-domain`;
export const platformOriginSecretName = (stage: string) => `poof-projects/${stage}/platform/origin-secret`;
export const platformStackName = (stage: string) => `PoofProjects-${stage}`;
export const buildProjectName = (stage: string) => `poof-projects-build-${stage}`;
export const applyProjectName = (stage: string) => `poof-projects-apply-${stage}`;
export const cfnExecRoleName = (stage: string) => `poof-projects-cfn-${stage}`;
/** Managed policy with everything Poof's own API may do on the projects platform. */
export const controlPolicyName = (stage: string) => `poof-projects-control-${stage}`;
/** Written by Poof after each release; the project site check only probes released environments. */
export const releaseParam = (stage: string, project: string, env: string) =>
  `${projectParamPrefix(stage, project)}/${env}/release`;
/** Container logs (D38): Poof's own host, and the projects host (streams `<project>/<env>/<app|db>`). */
export const hostLogGroupName = (stage: string) => `/poof/${stage}/host`;
export const projectLogGroupName = (stage: string) => `/poof-projects/${stage}/apps`;
/**
 * Apps on Lambda (D43): one Web Function per environment, with an execution role and a log group
 * of its own. Function and role share a name; IAM scopes both by the `poof-proj-<stage>-` prefix.
 */
export const lambdaFunctionName = (stage: string, project: string, env: string) => `poof-proj-${stage}-${project}-${env}`;
export const lambdaRoleName = lambdaFunctionName;
/** Lambda also writes to `<group>.local` and copies it here. */
export const lambdaLogGroupName = (stage: string, project: string, env: string) =>
  `/poof-projects/${stage}/lambda/${project}-${env}`;
/** `live` serves the public address. `next` gets a new revision first, for its health check. */
export const LAMBDA_ENDPOINTS = { live: 'live', next: 'next' } as const;
export const lambdaCodeKey = (project: string, tag: string) => `${project}/${tag}.zip`;
/** Answers 503 until the first release. The leading `_` can't be a project name. */
export const LAMBDA_PLACEHOLDER_KEY = '_poof/placeholder.zip';
export const LAMBDA_RUNTIME = 'nodejs24.x';
/** Permissions boundary of every app's execution role. */
export const lambdaBoundaryName = (stage: string) => `poof-projects-lambda-boundary-${stage}`;
export const platformCodeBucketParam = (stage: string) => `${platformParamPrefix(stage)}/code-bucket`;
export const platformLambdaOacParam = (stage: string) => `${platformParamPrefix(stage)}/lambda-oac-id`;
export const platformViewerHostFnParam = (stage: string) => `${platformParamPrefix(stage)}/viewer-host-function-arn`;
/** Tag that ties every resource (and its cost) to one project. */
export const PROJECT_TAG = 'poof:project';
/** CloudFront tells the host's Caddy which project and environment a request is for. */
export const PROJECT_HEADER = 'X-Poof-Project';
export const ORIGIN_HEADER = 'X-Poof-Origin';

/** Instances with this tag get hourly EBS snapshots (Data Lifecycle Manager, infra/aws/lib/snapshots.ts). */
export const SNAPSHOT_TAG = { key: 'poof:snapshots', value: 'hourly' } as const;

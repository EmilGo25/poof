/**
 * Names shared between the per-project stacks (this app), the projects platform
 * stack and the projects host. Changing one is a migration, not a rename.
 */
export const REGION = 'eu-north-1';

export const projectStackName = (stage: string, project: string) => `PoofProject-${stage}-${project}`;
export const projectRepoName = (stage: string, project: string) => `poof-proj-${stage}-${project}`;

/** Secrets Manager: `poof-projects/<stage>/<project>/<NAME>`, and per environment for Poof-made ones. */
export const projectSecretPrefix = (stage: string, project: string) => `poof-projects/${stage}/${project}`;
/** SSM: `/poof-projects/<stage>/<project>/...` */
export const projectParamPrefix = (stage: string, project: string) => `/poof-projects/${stage}/${project}`;

/** Written by the projects platform stack. */
export const platformOriginDomainParam = (stage: string) => `/poof-projects/${stage}/platform/origin-domain`;
export const platformOriginSecretName = (stage: string) => `poof-projects/${stage}/platform/origin-secret`;
/** Tag that ties every resource (and its cost) to one project. */
export const PROJECT_TAG = 'poof:project';
/** CloudFront tells the host's Caddy which project and environment a request is for. */
export const PROJECT_HEADER = 'X-Poof-Project';
export const ORIGIN_HEADER = 'X-Poof-Origin';

#!/usr/bin/env node
import { App } from 'aws-cdk-lib';
import { existsSync, readFileSync } from 'node:fs';
import { platformStackName } from '../../projects/lib/names.js';
import { PoofCoreStack } from '../lib/poof-core-stack.js';
import { PoofProjectsStack } from '../lib/projects-platform.js';

const app = new App();
const stage = (app.node.tryGetContext('stage') ?? 'dev') as 'dev' | 'prod';
// Image tag from -c factoryImageTag=…, else the last one scripts/deploy-factory.sh pushed.
const tagFile = new URL(`../.factory-image-tag.${stage}`, import.meta.url);
const factoryImageTag: string | undefined =
  app.node.tryGetContext('factoryImageTag') ?? (existsSync(tagFile) ? readFileSync(tagFile, 'utf8').trim() : undefined);
const read = (name: string) => {
  const f = new URL(`../${name}`, import.meta.url);
  return existsSync(f) ? readFileSync(f, 'utf8').trim() : undefined;
};
// The EC2 host (D34): on unless -c host=false. Its AMI is pinned on first deploy (scripts/deploy-host.sh).
const host = app.node.tryGetContext('host') === 'false' ? undefined : { amiId: read(`.host-ami.${stage}`) };

// Pushes to this repo's deploy branch may deploy (D35). The numeric ids (GitHub's immutable OIDC
// subject) come from the GitHub Actions runner, or from scripts/lib/aws.sh locally, never the repo.
const ownerId = app.node.tryGetContext('githubOwnerId') ?? process.env.GITHUB_REPOSITORY_OWNER_ID;
const repoId = app.node.tryGetContext('githubRepoId') ?? process.env.GITHUB_REPOSITORY_ID;
if (!ownerId || !repoId) {
  throw new Error('Set GITHUB_REPOSITORY_OWNER_ID and GITHUB_REPOSITORY_ID (scripts/deploy-*.sh do this) so the deploy role keeps its trust policy');
}
const githubDeploy = { repo: app.node.tryGetContext('githubRepo') ?? 'EmilGo25/poof', branch: 'main', ownerId, repoId };

// All Regional resources live in the AWS project's Region (D22); other Regions are denied by SCP.
const env = { account: process.env.POOF_AWS_ACCOUNT ?? process.env.CDK_DEFAULT_ACCOUNT, region: 'eu-north-1' };

// The platform under published projects (D37): on with the host, unless -c projects=false.
const projects =
  host && app.node.tryGetContext('projects') !== 'false'
    ? new PoofProjectsStack(app, platformStackName(stage), { stage, amiId: host.amiId, poofRepo: githubDeploy.repo, env })
    : undefined;

const core = new PoofCoreStack(app, `PoofCore-${stage}`, {
  stage,
  factoryImageTag,
  host,
  githubDeploy,
  projects: Boolean(projects),
  env,
  terminationProtection: stage === 'prod',
});
// The core stack attaches the projects control policy to Poof's host role by name.
if (projects) core.addStackDependency(projects);

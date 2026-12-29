#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { App } from 'aws-cdk-lib';
import { parseManifest } from '@poof/manifest';
import { projectStackName, REGION } from '../lib/names.js';
import { ProjectStack } from '../lib/project-stack.js';

/**
 * Synthesizes one project's stack from its poof.yaml. Run by the poof-projects-apply
 * CodeBuild project with Poof's repo checked out (never the project's code):
 *   cdk deploy -c manifest=/path/to/poof.yaml -c stage=dev --role-arn <restricted role>
 */
const app = new App();
const stage = app.node.tryGetContext('stage') ?? 'dev';
const manifestPath = app.node.tryGetContext('manifest');
if (!manifestPath) throw new Error('pass -c manifest=<path to poof.yaml>');

const parsed = parseManifest(readFileSync(manifestPath, 'utf8'));
if (!parsed.ok) throw new Error(`invalid poof.yaml:\n${parsed.errors.join('\n')}`);
if (!parsed.manifest.deploy) throw new Error('poof.yaml has no deploy: section');

const project = parsed.manifest.name;
new ProjectStack(app, projectStackName(stage, project), {
  stage,
  project,
  spec: parsed.manifest.deploy,
  serving: parsed.manifest.serving,
  qaOwnSecrets: parsed.manifest.qaOwnSecrets,
  env: { account: process.env.POOF_AWS_ACCOUNT ?? process.env.CDK_DEFAULT_ACCOUNT, region: REGION },
  description: `Poof published project ${project} (${stage}), from its poof.yaml deploy spec (D37)`,
});

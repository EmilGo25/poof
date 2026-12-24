#!/usr/bin/env node
import { App } from 'aws-cdk-lib';
import { existsSync, readFileSync } from 'node:fs';
import { PoofCoreStack } from '../lib/poof-core-stack.js';

const app = new App();
const stage = (app.node.tryGetContext('stage') ?? 'dev') as 'dev' | 'prod';
// Image tag from -c factoryImageTag=…, else the last one scripts/deploy-factory.sh pushed.
const tagFile = new URL(`../.factory-image-tag.${stage}`, import.meta.url);
const factoryImageTag: string | undefined =
  app.node.tryGetContext('factoryImageTag') ?? (existsSync(tagFile) ? readFileSync(tagFile, 'utf8').trim() : undefined);

// All Regional resources live in the AWS project's Region (D22); other Regions are denied by SCP.
new PoofCoreStack(app, `PoofCore-${stage}`, {
  stage,
  factoryImageTag,
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: 'eu-north-1' },
  terminationProtection: stage === 'prod',
});

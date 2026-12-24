#!/usr/bin/env node
import { App } from 'aws-cdk-lib';
import { PoofCoreStack } from '../lib/poof-core-stack.js';

const app = new App();
const stage = (app.node.tryGetContext('stage') ?? 'dev') as 'dev' | 'prod';

// All Regional resources live in the AWS project's Region (D22); other Regions are denied by SCP.
new PoofCoreStack(app, `PoofCore-${stage}`, {
  stage,
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: 'eu-north-1' },
  terminationProtection: stage === 'prod',
});

import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { PoofCoreStack } from '../lib/poof-core-stack.js';

const template = Template.fromStack(
  new PoofCoreStack(new App(), 'Test', { stage: 'dev', env: { account: '111111111111', region: 'eu-north-1' } }),
);

describe('PoofCoreStack', () => {
  it('blocks public access and enforces TLS on the artifacts bucket', () => {
    template.hasResourceProperties('AWS::S3::Bucket', {
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      },
    });
    template.hasResourceProperties('AWS::S3::BucketPolicy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({ Effect: 'Deny', Condition: { Bool: { 'aws:SecureTransport': 'false' } } }),
        ]),
      },
    });
  });

  it('creates an immutable, scanned ECR repo for the factory', () => {
    template.hasResourceProperties('AWS::ECR::Repository', {
      RepositoryName: 'poof-factory-dev',
      ImageTagMutability: 'IMMUTABLE',
      ImageScanningConfiguration: { ScanOnPush: true },
    });
  });

  it('lets only AgentCore in this account and Region assume the runtime role', () => {
    template.hasResourceProperties('AWS::IAM::Role', {
      RoleName: 'poof-agent-runtime-dev',
      AssumeRolePolicyDocument: {
        Statement: [
          {
            Action: 'sts:AssumeRole',
            Effect: 'Allow',
            Principal: { Service: 'bedrock-agentcore.amazonaws.com' },
            Condition: {
              StringEquals: { 'aws:SourceAccount': '111111111111' },
              ArnLike: { 'aws:SourceArn': 'arn:aws:bedrock-agentcore:eu-north-1:111111111111:*' },
            },
          },
        ],
      },
    });
  });

  it('limits Bedrock access to Anthropic models via EU inference profiles', () => {
    const policies = template.findResources('AWS::IAM::Policy');
    const statements = Object.values(policies).flatMap(
      (p) => (p as { Properties: { PolicyDocument: { Statement: Array<{ Sid?: string; Resource: unknown }> } } }).Properties.PolicyDocument.Statement,
    );
    const bedrock = statements.find((s) => s.Sid === 'BedrockClaude');
    expect(bedrock?.Resource).toEqual([
      'arn:aws:bedrock:eu-north-1:111111111111:inference-profile/eu.anthropic.*',
      'arn:aws:bedrock:*::foundation-model/anthropic.*',
    ]);
  });
});

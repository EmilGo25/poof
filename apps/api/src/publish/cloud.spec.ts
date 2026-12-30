import { CloudFormationClient } from '@aws-sdk/client-cloudformation';
import { type CreateWebFunctionRevisionCommand, LambdaWebClient } from '@aws-sdk/client-lambda-web';
import { S3Client } from '@aws-sdk/client-s3';
import { SSMClient } from '@aws-sdk/client-ssm';
import { deploySchema } from '@poof/manifest';
import type { PoofConfig } from '../config/config.js';
import { AwsProjectsCloud } from './cloud.js';

/** The environment variables in the request that creates a revision. */
async function revisionEnv(service: { env?: Record<string, string>; secrets?: string[] }) {
  vi.spyOn(SSMClient.prototype, 'send').mockImplementation(async () => ({ Parameter: { Value: 'code' } }));
  vi.spyOn(S3Client.prototype, 'send').mockImplementation(async () => ({ VersionId: 'v1' }));
  vi.spyOn(CloudFormationClient.prototype, 'send').mockImplementation(async () => ({
    Stacks: [{ Outputs: [{ OutputKey: 'QaRoleArn', OutputValue: 'the-qa-role' }] }],
  }));
  const send = vi.spyOn(LambdaWebClient.prototype, 'send').mockImplementation(async () => ({ revisionId: 'new' }));

  const cloud = new AwsProjectsCloud({ awsRegion: 'eu-north-1', stage: 'dev' } as PoofConfig);
  const spec = deploySchema.parse({ runtime: 'lambda', services: [{ name: 'web', port: 3000, ...service }] });
  expect(await cloud.createRevision({ project: 'shop', env: 'qa', tag: 't', spec })).toBe('new');
  return (send.mock.calls[0][0] as CreateWebFunctionRevisionCommand).input.serviceConfig!.environmentVariables!;
}

describe('creating a Lambda revision', () => {
  afterEach(() => vi.restoreAllMocks());

  it('sends no empty env values, which Lambda rejects', async () => {
    expect(await revisionEnv({ env: { NODE_ENV: 'production', BLANK: '' } })).toEqual({
      NODE_ENV: 'production',
      POOF_ENV: 'qa',
      POOF_PROJECT: 'shop',
      POOF_RELEASE: 't',
      POOF_SECRET_PREFIX: 'poof-projects/dev/shop',
    });
  });

  it('passes the names of the secrets the app has', async () => {
    expect(await revisionEnv({ secrets: ['B_KEY', 'A_KEY'] })).toMatchObject({ POOF_SECRETS: 'A_KEY,B_KEY' });
  });
});

import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';

/**
 * Reads a connection's credential from Secrets Manager with the runtime's execution role
 * (§4.5). The value is never part of the invocation payload or the runtime's environment,
 * and IAM limits the role to Poof's own secrets.
 */
export async function getCredential(secretId: string): Promise<string> {
  const client = new SecretsManagerClient({});
  const res = await client.send(new GetSecretValueCommand({ SecretId: secretId }));
  const value = res.SecretString?.trim();
  if (!value || value.startsWith('{')) {
    throw new Error('This agent connection has no credential yet: add it in Poof → Settings → Connections');
  }
  return value;
}

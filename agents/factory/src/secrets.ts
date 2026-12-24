import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';

/**
 * The owner's Claude subscription token (`claude setup-token`, §4.5). In AgentCore it is read
 * from Secrets Manager with the runtime's execution role; it is never part of the invocation
 * payload or the runtime's environment variables.
 */
export async function getClaudeToken(): Promise<string> {
  const secretId = process.env.CLAUDE_TOKEN_SECRET_ID;
  if (!secretId) throw new Error('CLAUDE_TOKEN_SECRET_ID is not set');
  const client = new SecretsManagerClient({});
  const res = await client.send(new GetSecretValueCommand({ SecretId: secretId }));
  const token = res.SecretString?.trim();
  if (!token || token.startsWith('{')) {
    throw new Error('Claude token is not set yet: paste it in Poof → Settings → Claude subscription');
  }
  return token;
}

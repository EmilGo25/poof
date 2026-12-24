/** Maps a Bedrock Converse error to a Poof model-access status. Pure, for testing. */
export type BedrockAccess = 'ready' | 'not_ready' | 'quota' | 'denied' | 'error';

export function classifyBedrockError(err: unknown): { access: BedrockAccess; message: string } {
  const name = (err as { name?: string })?.name ?? 'Error';
  const raw = (err as { message?: string })?.message ?? String(err);
  if (name === 'ResourceNotFoundException' && /use case details/i.test(raw)) {
    return {
      access: 'not_ready',
      message:
        'Claude on Bedrock is not ready yet: the Anthropic use-case form was submitted but approval has not propagated. AWS says to retry in about 15 minutes.',
    };
  }
  if (name === 'ThrottlingException' && /tokens per day/i.test(raw)) {
    return {
      access: 'quota',
      message: `Model access works, but the account's daily Bedrock token quota is used up or set very low (${raw}). It resets daily; new accounts often start with a low quota.`,
    };
  }
  if (name === 'AccessDeniedException') return { access: 'denied', message: `${name}: ${raw}` };
  if (/CredentialsProvider|ExpiredToken|credentials/i.test(name + raw)) {
    return { access: 'error', message: 'AWS credentials missing or expired. Run: aws login --profile poof' };
  }
  return { access: 'error', message: `${name}: ${raw}` };
}

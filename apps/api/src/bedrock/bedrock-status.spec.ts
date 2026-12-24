import { classifyBedrockError } from './bedrock-status.js';

const err = (name: string, message: string) => Object.assign(new Error(message), { name });

describe('classifyBedrockError', () => {
  it('treats the pending Anthropic use-case form as "not ready"', () => {
    const r = classifyBedrockError(
      err('ResourceNotFoundException', 'Model use case details have not been submitted for this account.'),
    );
    expect(r.access).toBe('not_ready');
  });
  it('surfaces access denials verbatim', () => {
    const r = classifyBedrockError(err('AccessDeniedException', 'anthropic.claude-sonnet-5 is not available for this account.'));
    expect(r).toEqual({ access: 'denied', message: 'AccessDeniedException: anthropic.claude-sonnet-5 is not available for this account.' });
  });
  it('points at aws login for expired credentials', () => {
    expect(classifyBedrockError(err('ExpiredTokenException', 'The security token included in the request is expired')).message).toMatch(
      /aws login/,
    );
  });
  it('maps the daily token quota throttle to quota', () => {
    const err = Object.assign(new Error('Too many tokens per day, please wait before trying again.'), { name: 'ThrottlingException' });
    expect(classifyBedrockError(err).access).toBe('quota');
  });
});

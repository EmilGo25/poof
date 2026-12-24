import { describe, expect, it } from 'vitest';
import { childEnv, redact, sh } from './exec.js';
import { BASE_DISALLOWED, describeAuth, eventsFromMessage, summarizeToolUse } from './agents/claude-code.js';
import { getAgent } from './agents/index.js';
import { detectVerifyCommand, installCommand } from './verify.js';

describe('detectVerifyCommand', () => {
  it('chains lint, typecheck and test when present (form-filler has lint + typecheck)', () => {
    expect(detectVerifyCommand(JSON.stringify({ scripts: { lint: 'next lint', typecheck: 'tsc --noEmit' } }))).toBe(
      'npm run lint && npm run typecheck',
    );
    expect(detectVerifyCommand(JSON.stringify({ scripts: { test: 'vitest run' } }))).toBe('npm test');
  });
  it("ignores npm's placeholder test script and bad JSON", () => {
    expect(detectVerifyCommand(JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1' } }))).toBeNull();
    expect(detectVerifyCommand('{nope')).toBeNull();
    expect(detectVerifyCommand(null)).toBeNull();
  });
});

describe('installCommand', () => {
  it('prefers the lockfile that exists', () => {
    expect(installCommand({ packageLock: true, pnpmLock: false, yarnLock: false })).toBe('npm ci');
    expect(installCommand({ packageLock: false, pnpmLock: false, yarnLock: false })).toBe('npm install');
    expect(installCommand({ packageLock: false, pnpmLock: true, yarnLock: false })).toContain('pnpm install');
  });
});

describe('redact', () => {
  it('removes every occurrence of each secret', () => {
    expect(redact('https://x-access-token:ghs_secret123@github.com and ghs_secret123', ['ghs_secret123'])).toBe(
      'https://x-access-token:***@github.com and ***',
    );
  });
});

describe('event mapping', () => {
  it('turns assistant text and tool calls into events, skipping subagent frames', () => {
    const msg = {
      type: 'assistant',
      parent_tool_use_id: null,
      message: {
        content: [
          { type: 'text', text: 'Adding the button.' },
          { type: 'tool_use', name: 'Edit', input: { file_path: 'app/page.tsx', old_string: 'a', new_string: 'b' } },
        ],
      },
    } as never;
    const events = eventsFromMessage(msg);
    expect(events.map((e) => e.type)).toEqual(['message', 'action']);
    expect(events[1]).toMatchObject({ tool: 'Edit', summary: 'app/page.tsx' });
    expect(eventsFromMessage({ ...(msg as object), parent_tool_use_id: 'x' } as never)).toEqual([]);
  });
  it('summarizes Bash commands on one line', () => {
    expect(summarizeToolUse('Bash', { command: 'npm run\n  lint' })).toBe('npm run lint');
  });
});

describe('childEnv', () => {
  it('drops NODE_ENV so repo installs keep devDependencies', () => {
    const env = childEnv({ FOO: '1' }, { NODE_ENV: 'production', PATH: '/bin' });
    expect(env).toMatchObject({ PATH: '/bin', FOO: '1', CI: '1', GIT_TERMINAL_PROMPT: '0' });
    expect(env).not.toHaveProperty('NODE_ENV');
  });
  it('strips AWS credentials and tokens but keeps the region', () => {
    const env = childEnv(undefined, {
      PATH: '/bin',
      AWS_REGION: 'eu-north-1',
      AWS_ACCESS_KEY_ID: 'AKIA…',
      AWS_SECRET_ACCESS_KEY: 's',
      AWS_SESSION_TOKEN: 't',
      AWS_CONTAINER_CREDENTIALS_FULL_URI: 'http://169.254.170.23/v1/credentials',
      AWS_CONTAINER_AUTHORIZATION_TOKEN: 'x',
      CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-x',
      GITHUB_TOKEN: 'ghs_x',
    });
    expect(Object.keys(env).sort()).toEqual(['AWS_REGION', 'CI', 'GIT_TERMINAL_PROMPT', 'PATH']);
  });
  it('is what sh() runs commands with', async () => {
    process.env.NODE_ENV = 'production';
    const r = await sh('echo "[${NODE_ENV-unset}]"', { cwd: process.cwd() });
    expect(r.output.trim()).toBe('[unset]');
  });
});

describe('describeAuth', () => {
  it('recognizes a subscription login', () => {
    const a = describeAuth('none', { subscriptionType: 'max', tokenSource: 'CLAUDE_CODE_OAUTH_TOKEN', apiProvider: 'firstParty' });
    expect(a.subscription).toBe(true);
    expect(a.detail).toContain('Claude subscription (max)');
  });
  it('recognizes a setup-token login that reports no plan', () => {
    const a = describeAuth('none', { tokenSource: 'CLAUDE_CODE_OAUTH_TOKEN', apiProvider: 'firstParty' });
    expect(a).toMatchObject({ subscription: true, plan: undefined });
    expect(a.detail).toContain('plan not reported');
  });
  it('flags API-key or third-party billing', () => {
    expect(describeAuth('ANTHROPIC_API_KEY', { apiProvider: 'firstParty' }).subscription).toBe(false);
    expect(describeAuth('none', { apiProvider: 'bedrock' }).subscription).toBe(false);
  });
  it('never includes the account email', () => {
    const a = describeAuth('none', { subscriptionType: 'pro', email: 'x@example.com' } as never);
    expect(a.detail).not.toContain('@');
  });
});

describe('agent registry', () => {
  it('resolves Claude Code and keeps the push/remote deny rules', () => {
    expect(getAgent('claude-code').kind).toBe('claude-code');
    expect(BASE_DISALLOWED).toEqual(expect.arrayContaining(['Bash(git push:*)', 'Bash(git remote:*)']));
    expect(() => getAgent('nope' as never)).toThrow(/Unknown coding agent/);
  });
});

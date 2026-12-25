import { homedir } from 'node:os';
import { join } from 'node:path';

function expandHome(p: string): string {
  return p.startsWith('~') ? join(homedir(), p.slice(1)) : p;
}

function required(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing required env var ${name} (see apps/api/.env.example)`);
  return v;
}

export interface PoofConfig {
  port: number;
  /** 127.0.0.1 locally; 0.0.0.0 on a host like Render. */
  host: string;
  databaseUrl: string;
  shellOrigin: string;
  apiOrigin: string;
  ownerLogin: string;
  /** GitHub's permanent numeric user id of the owner; logins can be renamed and re-registered. */
  ownerGithubId: number;
  /** GitHub App manifest setup routes. Off when hosted: the app is created once, locally. */
  setupEnabled: boolean;
  poofHome: string;
  /** GitHub App credentials file; on Render a read-only secret file (/etc/secrets/github-app.json). */
  githubAppFile: string;
  secureCookies: boolean;
  awsRegion: string;
  bedrockChatModelId: string;
  /** Legacy single-token secret from phase 1; imported as the first connection. */
  claudeTokenSecretId: string;
  /** CDK stage: names Secrets Manager paths (poof/<stage>/agents/…). */
  stage: string;
  /** local: the worker container on WORKER_URL; agentcore: the AgentCore runtime (§4.2). */
  workerMode: 'local' | 'agentcore';
  workerUrl: string;
  factoryRuntimeArn: string | null;
  factoryRuntimeQualifier: string;
  /** Full commit of the running Poof build; the apply job checks out infra/projects at it (D37). */
  poofCommit: string | null;
  /** Publish runs need the projects platform (PoofProjects-<stage>); off locally unless set. */
  publishEnabled: boolean;
}

export function loadConfig(): PoofConfig {
  const apiOrigin = process.env.API_ORIGIN ?? 'http://localhost:4001';
  const poofHome = expandHome(process.env.POOF_HOME ?? '~/.poof');
  return {
    port: Number(process.env.PORT ?? 4001),
    host: process.env.HOST ?? '127.0.0.1',
    databaseUrl: required('DATABASE_URL'),
    shellOrigin: process.env.SHELL_ORIGIN ?? 'http://localhost:4000',
    apiOrigin,
    ownerLogin: required('POOF_OWNER_GITHUB_LOGIN'),
    ownerGithubId: positiveInt('POOF_OWNER_GITHUB_ID'),
    setupEnabled: process.env.POOF_SETUP_ENABLED !== 'false',
    poofHome,
    githubAppFile: process.env.POOF_GITHUB_APP_FILE ?? `${poofHome}/github-app.json`,
    secureCookies: apiOrigin.startsWith('https://'),
    awsRegion: process.env.AWS_REGION ?? 'eu-north-1',
    // EU inference profile, verified with `aws bedrock list-inference-profiles` (D19 fallback, D22).
    bedrockChatModelId: process.env.BEDROCK_CHAT_MODEL_ID ?? 'eu.anthropic.claude-sonnet-4-6',
    claudeTokenSecretId: process.env.CLAUDE_TOKEN_SECRET_ID ?? 'poof/dev/claude-oauth-token',
    stage: process.env.POOF_STAGE ?? 'dev',
    workerMode: process.env.WORKER_MODE === 'agentcore' ? 'agentcore' : 'local',
    workerUrl: process.env.WORKER_URL ?? 'http://localhost:8080',
    factoryRuntimeArn: process.env.FACTORY_RUNTIME_ARN ?? null,
    factoryRuntimeQualifier: process.env.FACTORY_RUNTIME_QUALIFIER ?? 'live',
    poofCommit: /^[0-9a-f]{40}$/.test(process.env.POOF_COMMIT ?? '') ? process.env.POOF_COMMIT! : null,
    publishEnabled: process.env.POOF_PUBLISH_ENABLED === 'true',
  };
}

export const CONFIG = Symbol('POOF_CONFIG');

function positiveInt(name: string): number {
  const n = Number(required(name));
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error(`${name} must be a positive integer`);
  return n;
}

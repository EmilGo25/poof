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
  databaseUrl: string;
  shellOrigin: string;
  apiOrigin: string;
  ownerLogin: string;
  poofHome: string;
  secureCookies: boolean;
}

export function loadConfig(): PoofConfig {
  const apiOrigin = process.env.API_ORIGIN ?? 'http://localhost:4001';
  return {
    port: Number(process.env.PORT ?? 4001),
    databaseUrl: required('DATABASE_URL'),
    shellOrigin: process.env.SHELL_ORIGIN ?? 'http://localhost:4000',
    apiOrigin,
    ownerLogin: required('POOF_OWNER_GITHUB_LOGIN'),
    poofHome: expandHome(process.env.POOF_HOME ?? '~/.poof'),
    secureCookies: apiOrigin.startsWith('https://'),
  };
}

export const CONFIG = Symbol('POOF_CONFIG');

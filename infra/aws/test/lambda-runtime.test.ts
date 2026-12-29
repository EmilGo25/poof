import { App } from 'aws-cdk-lib';
import { type ChildProcess, spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { createServer, get, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
// @ts-expect-error plain JS: the build job runs it without a build step
import { appConfig, startCommand } from '../../lambda-runtime/pack.mjs';
import { PoofProjectsStack } from '../lib/projects-platform.js';

/** Starts and secrets of a published app on Lambda (D43), with the real bundled shim. */
describe('startup shim', () => {
  let kit: string;
  let secretsManager: Server;
  const secrets: Record<string, string | number> = {
    'p/x/SHARED': 'shared',
    'p/x/OWN': 'shared-own',
    'p/x/qa/SHARED': 'poof:not-set',
    'p/x/qa/OWN': 'qa-own',
    'p/x/OLD': 'before-d41',
    'p/x/DENIED': 'prod-key',
    'p/x/qa/DENIED': 400,
  };
  const running: ChildProcess[] = [];

  beforeAll(async () => {
    const out = mkdtempSync(join(tmpdir(), 'shim-out-'));
    const app = new App({ outdir: out });
    new PoofProjectsStack(app, 'P', { stage: 'dev', poofRepo: 'o/p', env: { account: '111111111111', region: 'eu-north-1' } });
    app.synth();
    kit = readdirSync(out).map((f) => join(out, f)).find((f) => existsSync(join(f, 'pack.mjs')))!;

    secretsManager = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const v = secrets[JSON.parse(body).SecretId];
        const fail = (type: string) => res.writeHead(400, { 'content-type': 'application/x-amz-json-1.1' }).end(JSON.stringify({ __type: type }));
        if (v === undefined) fail('ResourceNotFoundException');
        else if (typeof v === 'number') fail('AccessDeniedException');
        else res.writeHead(200, { 'content-type': 'application/x-amz-json-1.1' }).end(JSON.stringify({ SecretString: v }));
      });
    }).listen(0, '127.0.0.1');
    await new Promise((r) => secretsManager.once('listening', r));
  });
  afterAll(() => {
    running.forEach((p) => p.kill());
    secretsManager.close();
  });

  const SERVER = `
    const http = require('node:http');
    if (require.main !== module) throw new Error('not the main module');
    http.createServer((q, s) => s.end(JSON.stringify({ env: process.env, cwd: process.cwd(), args: process.argv.slice(2), headers: q.headers, raw: q.rawHeaders })))
      .listen(process.env.PORT, process.env.HOSTNAME);`;

  async function start(env: Record<string, string>, app: Record<string, unknown> = {}, files: Record<string, string> = { 'server.js': SERVER }) {
    const dir = mkdtempSync(join(tmpdir(), 'shim-app-'));
    cpSync(join(kit, 'index.js'), join(dir, 'index.js'));
    mkdirSync(join(dir, 'app'));
    for (const [f, text] of Object.entries(files)) writeFileSync(join(dir, 'app', f), text);
    writeFileSync(join(dir, 'app.json'), JSON.stringify({ script: 'server.js', args: ['--x'], env: { FROM_IMAGE: 'image', BOTH: 'image' }, ...app }));
    const probe = createServer().listen(0, '127.0.0.1');
    await new Promise((r) => probe.once('listening', r));
    const port = (probe.address() as AddressInfo).port;
    await new Promise((r) => probe.close(r));
    // Loaded by another module, as Lambda's runtime does.
    const p = spawn(process.execPath, ['-e', `require(${JSON.stringify(join(dir, 'index.js'))})`], {
      env: {
        PATH: process.env.PATH,
        AWS_REGION: 'eu-north-1',
        AWS_ACCESS_KEY_ID: 'test',
        AWS_SECRET_ACCESS_KEY: 'test',
        AWS_ENDPOINT_URL_SECRETS_MANAGER: `http://127.0.0.1:${(secretsManager.address() as AddressInfo).port}`,
        AWS_LAMBDA_HTTP_ENDPOINT: `127.0.0.1:${port}`,
        POOF_SECRET_PREFIX: 'p/x',
        BOTH: 'spec',
        ...env,
      },
    });
    running.push(p);
    let log = '';
    p.stderr.on('data', (c) => (log += c));
    const exit = new Promise<number | null>((r) => p.once('exit', r));
    const request = (headers: IncomingHttpHeaders = {}) =>
      new Promise<any>((resolve, reject) => {
        const until = Date.now() + 8000;
        const go = () =>
          get({ host: '127.0.0.1', port, headers }, (res) => {
            let body = '';
            res.on('data', (c) => (body += c));
            res.on('end', () => resolve(JSON.parse(body)));
          }).on('error', (e) => (Date.now() > until ? reject(new Error(`${e.message}\n${log}`)) : setTimeout(go, 50)));
        go();
      });
    return { request, exit, log: () => log, dir };
  }

  it('starts the app where Lambda expects it, with the env of the image and the spec', async () => {
    const a = await start({ POOF_ENV: 'prod', POOF_SECRETS: '' });
    const r = await a.request();
    expect(r.env).toMatchObject({ FROM_IMAGE: 'image', BOTH: 'spec', POOF_ENV: 'prod' });
    expect(r.cwd).toMatch(/\/app$/);
    expect(r.args).toEqual(['--x']);
  });

  it("gives QA its own secrets, or the shared ones it doesn't have; prod only the shared ones", async () => {
    const qa = await (await start({ POOF_ENV: 'qa', POOF_SECRETS: 'SHARED,OWN,OLD' })).request();
    expect(qa.env).toMatchObject({ SHARED: 'shared', OWN: 'qa-own', OLD: 'before-d41' });
    expect(qa.env).not.toHaveProperty('POOF_SECRETS');
    const prod = await (await start({ POOF_ENV: 'prod', POOF_SECRETS: 'SHARED,OWN' })).request();
    expect(prod.env).toMatchObject({ SHARED: 'shared', OWN: 'shared-own' });
  });

  it("doesn't start QA on the shared key when its own can't be read", async () => {
    const a = await start({ POOF_ENV: 'qa', POOF_SECRETS: 'DENIED' });
    expect(await a.exit).toBe(1);
    expect(a.log()).toMatch(/AccessDenied/);
  });

  it("shows the app the visitor's address, not Lambda's", async () => {
    const a = await start({ POOF_ENV: 'prod' });
    const r = await a.request({ host: 'fn.lambda-web.on.aws', 'x-forwarded-host': 'd1.cloudfront.net', 'x-forwarded-proto': 'http' });
    expect(r.headers).toMatchObject({ host: 'd1.cloudfront.net', 'x-forwarded-proto': 'https' });
    expect(r.raw.join()).not.toContain('lambda-web');
  });

  it('runs ES modules', async () => {
    const esm = `import http from 'node:http'; http.createServer((q, s) => s.end('{"esm":true}')).listen(process.env.PORT, process.env.HOSTNAME); await 1;`;
    const a = await start({ POOF_ENV: 'prod' }, { script: 'main.mjs' }, { 'main.mjs': esm });
    expect(await a.request()).toEqual({ esm: true });
  });
});

describe('packing an image', () => {
  const start = (Entrypoint: string[] | null, Cmd: string[] | null) => startCommand({ Entrypoint, Cmd });

  it('finds the script node runs', () => {
    const expected = { script: 'server.js', args: [] };
    expect(start(['docker-entrypoint.sh'], ['node', 'server.js'])).toEqual(expected);
    expect(start(['/usr/bin/tini', '--'], ['node', 'server.js'])).toEqual(expected);
    expect(start(null, ['/bin/sh', '-c', 'node server.js'])).toEqual(expected);
    expect(start(['node'], ['dist/main.js', '--port', '1'])).toEqual({ script: 'dist/main.js', args: ['--port', '1'] });
  });

  it('refuses anything else, and says why', () => {
    for (const cmd of [['npm', 'start'], ['node'], ['node', '--inspect', 'x.js'], ['python', 'app.py'], ['/bin/sh', '-c', 'migrate && node x.js'], []]) {
      expect(() => start(null, cmd)).toThrow(/starts with `node <file>`/);
    }
  });

  it("keeps the image's env but not its machinery, and stays inside WORKDIR", () => {
    const config = { WorkingDir: '/app/', Cmd: ['node', '/app/server.js'], Env: ['PATH=/bin', 'NODE_ENV=production', 'PORT=3000', 'A=b=c'] };
    expect(appConfig(config)).toEqual({ workdir: '/app', app: { script: 'server.js', args: [], env: { NODE_ENV: 'production', A: 'b=c' } } });
    expect(() => appConfig({ ...config, WorkingDir: '' })).toThrow(/WORKDIR/);
    expect(() => appConfig({ ...config, Cmd: ['node', '/srv/x.js'] })).toThrow(/outside/);
  });
});

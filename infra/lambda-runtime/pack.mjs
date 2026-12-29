#!/usr/bin/env node
/**
 * Turns a built image into a Lambda Web Function package (D43), in the build job:
 *   node pack.mjs <image> <out.zip>     (index.js, the bundled shim, sits next to this file)
 * The zip has index.js, app.json (how the image starts, and its env) and app/ (the image's WORKDIR).
 * Nothing outside WORKDIR is carried over: Lambda has its own Node.js and system libraries.
 */
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const MAX_BYTES = 512 * 1024 * 1024;
/** The image's own machinery; Lambda's values must win. */
const SKIP_ENV = new Set(['PATH', 'HOME', 'HOSTNAME', 'PORT', 'NODE_VERSION', 'YARN_VERSION']);

/** @returns {{script: string, args: string[]}} what `node` runs, from the image's entrypoint and command */
export function startCommand(config) {
  let cmd = [...(config.Entrypoint ?? []), ...(config.Cmd ?? [])];
  const original = cmd.join(' ');
  if (path.basename(cmd[0] ?? '') === 'docker-entrypoint.sh') cmd = cmd.slice(1);
  if (['tini', 'dumb-init'].includes(path.basename(cmd[0] ?? ''))) cmd = cmd.slice(cmd[1] === '--' ? 2 : 1);
  // CMD node server.js, written without brackets
  if (cmd.length === 3 && /^(\/bin\/)?sh$/.test(cmd[0]) && cmd[1] === '-c' && /^[\w./ =:-]+$/.test(cmd[2])) {
    cmd = cmd[2].trim().replace(/^exec /, '').split(/ +/);
  }
  const [node, script, ...args] = cmd;
  if (!['node', 'nodejs'].includes(path.basename(node ?? '')) || !script || script.startsWith('-')) {
    throw new Error(`Lambda needs an image that starts with \`node <file>\`; this one starts with \`${original}\`. Change its CMD, or use runtime: ec2`);
  }
  return { script, args };
}

export function appConfig(config) {
  const env = Object.fromEntries((config.Env ?? []).map((e) => [e.slice(0, e.indexOf('=')), e.slice(e.indexOf('=') + 1)]));
  for (const k of Object.keys(env)) if (SKIP_ENV.has(k) || k.startsWith('AWS_LAMBDA_')) delete env[k];
  const workdir = path.posix.normalize(config.WorkingDir || '/').replace(/(.)\/$/, '$1');
  if (workdir === '/') throw new Error('Lambda needs an image with a WORKDIR that holds the app');
  let { script, args } = startCommand(config);
  if (path.posix.isAbsolute(script)) script = path.posix.relative(workdir, script);
  if (path.posix.normalize(script).startsWith('..')) throw new Error(`${script} is outside the image's WORKDIR (${workdir})`);
  return { workdir, app: { script, args, env } };
}

function size(p) {
  const s = lstatSync(p);
  return s.isDirectory() ? readdirSync(p).reduce((n, f) => n + size(path.join(p, f)), 0) : s.size;
}

function pack(image, out) {
  const docker = (...a) => execFileSync('docker', a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim();
  const { workdir, app } = appConfig(JSON.parse(docker('image', 'inspect', image))[0].Config);
  const dir = mkdtempSync(path.join(tmpdir(), 'pack-'));
  mkdirSync(path.join(dir, 'app'));
  const id = docker('create', image);
  try {
    docker('cp', `${id}:${workdir}/.`, path.join(dir, 'app'));
  } finally {
    docker('rm', id);
  }
  if (![app.script, `${app.script}.js`].some((f) => existsSync(path.join(dir, 'app', f)))) {
    throw new Error(`${app.script} isn't in the image's WORKDIR (${workdir})`);
  }
  writeFileSync(path.join(dir, 'app.json'), JSON.stringify(app));
  copyFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'index.js'), path.join(dir, 'index.js'));
  // Lambda runs the app as its own user, so every file must be readable by others.
  execFileSync('chmod', ['-R', 'a+rX', dir]);
  const bytes = size(dir);
  const mb = (n) => `${Math.ceil(n / 1024 / 1024)} MB`;
  if (bytes > MAX_BYTES) throw new Error(`the app is ${mb(bytes)} unpacked; Lambda allows ${mb(MAX_BYTES)}`);
  execFileSync('zip', ['-qry', path.resolve(out), '.'], { cwd: dir, stdio: 'inherit' });
  console.log(`packed ${image}: node ${app.script}, ${mb(bytes)} (${mb(statSync(out).size)} zipped)`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    pack(process.argv[2], process.argv[3]);
  } catch (e) {
    console.error(`✗ ${e.message}`);
    process.exit(1);
  }
}

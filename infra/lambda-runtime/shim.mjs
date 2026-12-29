/**
 * The index.js of every published app on Lambda (D42). It gives an app built for a container what
 * the projects host gives it (infra/projects-host/release.sh), then starts it in this process:
 *  - the image's own env, and PORT/HOSTNAME from where Lambda expects the server
 *  - secrets, read here at startup: a revision's env vars are stored in plain text
 *  - the address the visitor used as the Host header; Lambda needs its own name there
 * Bundled with its imports by infra/aws (the Lambda runtime has no AWS SDK), next to app.json and app/.
 */
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import Module from 'node:module';
import path from 'node:path';

// Bundled as CommonJS, so this is where index.js is, however Lambda loads it.
const root = __dirname;

/** Same rules as app_secret in infra/projects-host/lib.sh; QA_SECRET_UNSET is in packages/manifest. */
async function appSecret(client, prefix, env, name) {
  const read = async (id) => (await client.send(new GetSecretValueCommand({ SecretId: `${prefix}/${id}` }))).SecretString;
  if (env === 'qa') {
    try {
      const own = await read(`qa/${name}`);
      if (own !== 'poof:not-set') return own;
    } catch (e) {
      // Any other error stops the start, so QA never gets the shared value by accident.
      if (e.name !== 'ResourceNotFoundException') throw e;
    }
  }
  return read(name);
}

/** Only CloudFront can call the function, and its viewer-host function always overwrites this header. */
function restoreHost(req) {
  const host = req.headers['x-forwarded-host'];
  if (!host) return;
  req.headers.host = host;
  req.headers['x-forwarded-proto'] = 'https';
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    if (req.rawHeaders[i].toLowerCase() === 'host') req.rawHeaders[i + 1] = host;
  }
}

async function start() {
  const { script, args, env } = JSON.parse(readFileSync(path.join(root, 'app.json'), 'utf8'));
  for (const [k, v] of Object.entries(env)) process.env[k] ??= v;

  const names = (process.env.POOF_SECRETS ?? '').split(',').filter(Boolean);
  if (names.length) {
    const client = new SecretsManagerClient({});
    const values = await Promise.all(names.map((n) => appSecret(client, process.env.POOF_SECRET_PREFIX, process.env.POOF_ENV, n)));
    names.forEach((n, i) => (process.env[n] = values[i]));
  }
  delete process.env.POOF_SECRETS;
  delete process.env.POOF_SECRET_PREFIX;

  const [host, port] = process.env.AWS_LAMBDA_HTTP_ENDPOINT.split(':');
  process.env.HOSTNAME = host;
  process.env.PORT = port;

  const emit = http.Server.prototype.emit;
  http.Server.prototype.emit = function (event, ...rest) {
    if (event === 'request' || event === 'upgrade') restoreHost(rest[0]);
    return emit.call(this, event, ...rest);
  };

  const app = path.join(root, 'app');
  process.chdir(app);
  process.argv = [process.argv[0], path.resolve(app, script), ...args];
  Module.runMain(); // as `node <script>` does: require.main and ES modules work
}

start().catch((e) => {
  console.error(e);
  process.exit(1);
});

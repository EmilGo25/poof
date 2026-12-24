import { createSign } from 'node:crypto';

const b64url = (input: string | Buffer) => Buffer.from(input).toString('base64url');

/**
 * A GitHub App JWT (RS256), valid for 9 minutes and backdated 60 s for clock drift.
 * https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-json-web-token-jwt-for-a-github-app
 */
export function createAppJwt(issuer: string | number, pem: string, nowSeconds = Math.floor(Date.now() / 1000)): string {
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = b64url(JSON.stringify({ iat: nowSeconds - 60, exp: nowSeconds + 540, iss: String(issuer) }));
  const signer = createSign('RSA-SHA256');
  signer.update(`${header}.${payload}`);
  return `${header}.${payload}.${signer.sign(pem).toString('base64url')}`;
}

import { createVerify, generateKeyPairSync } from 'node:crypto';
import { createAppJwt } from './jwt.js';

describe('createAppJwt', () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();

  it('produces a verifiable RS256 token with GitHub-required claims', () => {
    const token = createAppJwt('Iv1.abc', pem, 1_000_000);
    const [h, p, sig] = token.split('.');
    const verifier = createVerify('RSA-SHA256');
    verifier.update(`${h}.${p}`);
    expect(verifier.verify(publicKey, Buffer.from(sig, 'base64url'))).toBe(true);
    expect(JSON.parse(Buffer.from(h, 'base64url').toString())).toEqual({ alg: 'RS256', typ: 'JWT' });
    expect(JSON.parse(Buffer.from(p, 'base64url').toString())).toEqual({
      iat: 999_940,
      exp: 1_000_540,
      iss: 'Iv1.abc',
    });
  });
});

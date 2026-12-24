/**
 * When poof.yaml has no `factory.verify`, derive one from package.json scripts:
 * lint, typecheck and test, in that order, skipping npm's placeholder test script.
 */
export function detectVerifyCommand(packageJson: string | null): string | null {
  if (!packageJson) return null;
  let scripts: Record<string, string> = {};
  try {
    scripts = (JSON.parse(packageJson) as { scripts?: Record<string, string> }).scripts ?? {};
  } catch {
    return null;
  }
  const steps: string[] = [];
  if (scripts.lint) steps.push('npm run lint');
  if (scripts.typecheck) steps.push('npm run typecheck');
  else if (scripts['type-check']) steps.push('npm run type-check');
  if (scripts.test && !/no test specified/.test(scripts.test)) steps.push('npm test');
  return steps.length ? steps.join(' && ') : null;
}

export function installCommand(files: { packageLock: boolean; pnpmLock: boolean; yarnLock: boolean }): string {
  if (files.pnpmLock) return 'corepack enable && pnpm install --frozen-lockfile';
  if (files.yarnLock) return 'corepack enable && yarn install --frozen-lockfile';
  return files.packageLock ? 'npm ci' : 'npm install';
}

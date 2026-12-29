import { runtimeOf, secretNames, type DeploySpec } from '@poof/manifest';
import type { PullFile } from '../github/github.service.js';

/**
 * Which fixes may go to QA before the owner has seen them (D44, docs/SYSTEM_DESIGN.md §4.7).
 * Everything else keeps two approvals: the merge, then the promotion. Each function returns
 * the reason to show the owner, or null.
 */

const TEST_FILE = /(^|\/)(tests?|__tests__|e2e|spec|specs)\/|(\.|_|-)(test|spec|e2e)\.[^/]+$|(^|\/)test_[^/]+$/i;

/** Files whose change matters beyond the code itself, so the owner looks before anything runs. */
function protects(path: string, dockerfile: string | undefined): string | null {
  const name = path.split('/').pop()!;
  if (/^poof\.ya?ml$/.test(path)) return 'the deploy settings';
  if (path === dockerfile || /^(dockerfile|containerfile)(\.|$)|\.dockerfile$|^\.dockerignore$/i.test(name)) return 'the Dockerfile';
  if (/(^|\/)(migrations?|migrate|alembic|drizzle)\//i.test(path) || /\.sql$/i.test(name)) return 'a database migration';
  if (/^\.(github|circleci)\//.test(path) || /^\.gitlab-ci\.ya?ml$/.test(path)) return 'the CI setup';
  return null;
}

export function protectedChange(files: PullFile[], spec: DeploySpec): string | null {
  // GitHub stops listing there, so the rest would go unchecked.
  if (files.length >= 3000) return 'it changes too many files to check';
  const dockerfile = spec.services[0]?.dockerfile?.replace(/^(\.\/)+/, '');
  for (const f of files) {
    for (const path of [f.filename, ...(f.previous_filename ? [f.previous_filename] : [])]) {
      const what = protects(path, dockerfile);
      if (what) return `it changes ${what} (${path})`;
    }
    // Adding to a test file is how most fixes are proven; taking lines out could hide a failure.
    const old = f.previous_filename ?? f.filename;
    if (f.status !== 'added' && TEST_FILE.test(old) && (f.status !== 'modified' || f.deletions > 0))
      return `it changes an existing test (${old})`;
  }
  return null;
}

/** Unreviewed code must not be able to read a key that prod uses (D41). */
export function sharedKeys(
  spec: DeploySpec,
  secrets: Array<{ name: string; qaAvailable: boolean; qaSetAt: Date | null }>,
  isolated: boolean,
): string | null {
  const names = secretNames(spec);
  const missing = names.filter((n) => !secrets.some((s) => s.name === n && s.qaAvailable && s.qaSetAt));
  if (missing.length) return `QA has no value of its own for ${missing.join(', ')}; set it on the Publish page`;
  // On the projects host the app never holds AWS credentials; on Lambda it runs with its role's.
  if (names.length && runtimeOf(spec) === 'lambda' && !isolated)
    return "QA can still read the keys it shared with prod; the app's next release removes that";
  return null;
}

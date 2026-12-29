import { deploySchema } from '@poof/manifest';
import { protectedChange, sharedKeys } from './fix-policy.js';

const spec = deploySchema.parse({ services: [{ name: 'web', port: 3000, dockerfile: './deploy/web.Containerfile', secrets: ['A', 'B'] }] });
const file = (filename: string, status = 'modified', deletions = 1, previous_filename?: string) => ({ filename, status, deletions, previous_filename });

describe('protectedChange', () => {
  it.each([
    ['poof.yaml', /deploy settings/],
    ['Dockerfile', /Dockerfile/],
    ['Dockerfile.prod', /Dockerfile/],
    ['.dockerignore', /Dockerfile/],
    ['deploy/web.Containerfile', /Dockerfile/],
    ['prisma/migrations/2026_x/migration.sql', /migration/],
    ['db/migrate/001_add.rb', /migration/],
    ['.github/workflows/ci.yml', /CI/],
    ['src/cart.test.ts', /existing test/],
    ['tests/test_cart.py', /existing test/],
    ['pkg/cart_test.go', /existing test/],
  ])('holds back a change to %s', (name, reason) => {
    expect(protectedChange([file('src/a.ts'), file(name)], spec)).toMatch(reason);
  });

  it('holds back a protected file or test that was renamed or deleted', () => {
    expect(protectedChange([file('old.yaml', 'renamed', 0, 'poof.yaml')], spec)).toMatch(/deploy settings/);
    expect(protectedChange([file('src/cart.ts', 'renamed', 0, 'src/cart.test.ts')], spec)).toMatch(/existing test/);
    expect(protectedChange([file('src/cart.test.ts', 'removed', 9)], spec)).toMatch(/existing test/);
  });

  it('lets code, new tests and additions to a test file through', () => {
    const files = [file('src/cart.ts'), file('src/new.test.ts', 'added', 0), file('src/cart.test.ts', 'modified', 0), file('src/latest.ts'), file('package.json')];
    expect(protectedChange(files, spec)).toBeNull();
  });

  it("doesn't trust a list GitHub cut short", () => {
    expect(protectedChange(Array.from({ length: 3000 }, () => file('a.ts')), spec)).toMatch(/too many/);
  });
});

describe('sharedKeys', () => {
  const at = new Date();
  const own = ['A', 'B'].map((name) => ({ name, qaAvailable: true, qaSetAt: at }));
  const lambda = { ...spec, runtime: 'lambda' as const };

  it('asks for every key to have a QA value', () => {
    expect(sharedKeys(spec, own, false)).toBeNull();
    expect(sharedKeys(spec, [own[0]], false)).toMatch(/for B/);
    expect(sharedKeys(spec, [own[0], { ...own[1], qaSetAt: null }], false)).toMatch(/for B/);
  });

  it("also asks a Lambda app's QA role to have lost the shared keys", () => {
    expect(sharedKeys(lambda, own, false)).toMatch(/next release/);
    expect(sharedKeys(lambda, own, true)).toBeNull();
    expect(sharedKeys({ ...lambda, services: [{ ...spec.services[0], secrets: [] }] }, [], false)).toBeNull();
  });
});

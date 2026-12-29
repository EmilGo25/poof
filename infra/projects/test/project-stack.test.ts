import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { deploySchema } from '@poof/manifest';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { QA_SECRET_UNSET } from '../lib/names.js';
import { ProjectStack } from '../lib/project-stack.js';

const env = { account: '111111111111', region: 'eu-north-1' };
const synth = (spec: unknown, project = 'form-filler') =>
  Template.fromStack(
    new ProjectStack(new App(), 'Test', { stage: 'dev', project, spec: deploySchema.parse(spec), env }),
  );

const webOnly = { services: [{ name: 'web', port: 3000, health: '/api/health', secrets: ['ANTHROPIC_API_KEY'] }] };
const withDb = {
  services: [{ name: 'web', port: 3000, migrate: 'npx prisma migrate deploy', secrets: ['SESSION_KEY'] }],
  postgres: {},
};

describe('ProjectStack: web only (form-filler)', () => {
  const t = synth(webOnly);

  it('creates an immutable, scanned image repository with a rollback window', () => {
    t.hasResourceProperties('AWS::ECR::Repository', {
      RepositoryName: 'poof-proj-dev-form-filler',
      ImageTagMutability: 'IMMUTABLE',
      ImageScanningConfiguration: { ScanOnPush: true },
      LifecyclePolicy: { LifecyclePolicyText: Match.stringLikeRegexp('"countNumber":20') },
    });
  });

  it('creates one secret per declared name, with a generated placeholder', () => {
    t.hasResourceProperties('AWS::SecretsManager::Secret', {
      Name: 'poof-projects/dev/form-filler/ANTHROPIC_API_KEY',
      GenerateSecretString: Match.objectLike({ PasswordLength: 32 }),
    });
  });

  it('adds a QA secret per name, marked as not set in the way the host script checks', () => {
    t.resourceCountIs('AWS::SecretsManager::Secret', 2);
    t.hasResourceProperties('AWS::SecretsManager::Secret', {
      Name: 'poof-projects/dev/form-filler/qa/ANTHROPIC_API_KEY',
      SecretString: QA_SECRET_UNSET,
    });
    const lib = readFileSync(new URL('../../projects-host/lib.sh', import.meta.url), 'utf8');
    expect(lib).toContain(`QA_SECRET_UNSET='${QA_SECRET_UNSET}'`);
  });

  it('gives QA and prod their own CloudFront address, routed by project header', () => {
    t.resourceCountIs('AWS::CloudFront::Distribution', 2);
    for (const env of ['qa', 'prod']) {
      t.hasResourceProperties('AWS::CloudFront::Distribution', {
        DistributionConfig: Match.objectLike({
          PriceClass: 'PriceClass_100',
          DefaultCacheBehavior: Match.objectLike({ ViewerProtocolPolicy: 'redirect-to-https' }),
          Origins: [
            Match.objectLike({
              OriginCustomHeaders: Match.arrayWith([
                {
                  HeaderName: 'X-Poof-Origin',
                  HeaderValue: '{{resolve:secretsmanager:poof-projects/dev/platform/origin-secret:SecretString:::}}',
                },
                { HeaderName: 'X-Poof-Project', HeaderValue: `form-filler.${env}` },
              ]),
            }),
          ],
        }),
      });
    }
  });

  it('reads the projects host address from SSM, not from code', () => {
    const params = t.toJSON().Parameters ?? {};
    expect(Object.values(params).map((p: any) => p.Default)).toContain('/poof-projects/dev/platform/origin-domain');
  });

  it('writes the validated spec and both URLs to SSM for the host', () => {
    t.hasResourceProperties('AWS::SSM::Parameter', {
      Name: '/poof-projects/dev/form-filler/spec',
      Value: Match.stringLikeRegexp('"project":"form-filler".*"port":3000'),
    });
    for (const env of ['qa', 'prod']) {
      t.hasResourceProperties('AWS::SSM::Parameter', { Name: `/poof-projects/dev/form-filler/${env}/url` });
    }
  });

  it('never writes a release param (Poof owns what is live)', () => {
    const names = Object.values(t.findResources('AWS::SSM::Parameter')).map((r: any) => r.Properties.Name);
    expect(names.some((n: string) => n.includes('release'))).toBe(false);
  });

  it('tags resources with the project', () => {
    t.hasResourceProperties('AWS::ECR::Repository', {
      Tags: Match.arrayWith([{ Key: 'poof:project', Value: 'form-filler' }]),
    });
  });

  it('creates only catalog resource types', () => {
    const allowed = new Set([
      'AWS::ECR::Repository',
      'AWS::SecretsManager::Secret',
      'AWS::CloudFront::Distribution',
      'AWS::SSM::Parameter',
    ]);
    const types = Object.values(t.toJSON().Resources).map((r: any) => r.Type);
    expect(types.filter((x) => !allowed.has(x))).toEqual([]);
  });
});

describe('ProjectStack: web + Postgres', () => {
  const t = synth(withDb, 'notes');

  it('adds a Postgres password per environment', () => {
    t.resourceCountIs('AWS::SecretsManager::Secret', 4);
    for (const env of ['qa', 'prod']) {
      t.hasResourceProperties('AWS::SecretsManager::Secret', { Name: `poof-projects/dev/notes/${env}/db-password` });
    }
  });

  it('passes postgres and migrate through', () => {
    t.hasResourceProperties('AWS::SSM::Parameter', {
      Name: '/poof-projects/dev/notes/spec',
      Value: Match.stringLikeRegexp('"migrate":"npx prisma migrate deploy".*"postgres":\\{"version":17\\}'),
    });
  });
});

describe('ProjectStack: guards', () => {
  it('rejects bad project names', () => {
    expect(() => synth(webOnly, 'Bad_Name')).toThrow(/invalid project name/);
  });

  it('rejects a spec too big for SSM', () => {
    const env = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`V${i}`, 'x'.repeat(1000)]));
    expect(() => synth({ services: [{ name: 'web', port: 3000, env }] })).toThrow(/limit is 4096/);
  });
});

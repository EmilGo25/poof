import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { deploySchema } from '@poof/manifest';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { QA_SECRET_UNSET } from '../lib/names.js';
import { ProjectStack, type ProjectStackProps } from '../lib/project-stack.js';

const env = { account: '111111111111', region: 'eu-north-1' };
const synth = (spec: unknown, project = 'form-filler', serving?: ProjectStackProps['serving'], qaOwnSecrets?: boolean) =>
  Template.fromStack(
    new ProjectStack(new App(), 'Test', { stage: 'dev', project, spec: deploySchema.parse(spec), serving, qaOwnSecrets, env }),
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

describe('ProjectStack: on Lambda (D43)', () => {
  const onLambda = { ...webOnly, runtime: 'lambda' };
  const t = synth(onLambda);
  const json = t.toJSON();
  const byType = (tpl: Template, type: string) => Object.values(tpl.findResources(type)) as any[];

  it('has a function per environment and nothing on the host', () => {
    t.resourceCountIs('AWS::ECR::Repository', 0);
    expect(byType(t, 'AWS::Lambda::WebFunction').map((r) => r.Properties.FunctionName)).toEqual([
      'poof-proj-dev-form-filler-qa',
      'poof-proj-dev-form-filler-prod',
    ]);
    expect(JSON.stringify(json)).not.toMatch(/origin-secret|origin-domain/);
  });

  it('never changes the endpoints or the placeholder: that would undo the live releases', () => {
    // CloudFormation writes the weights again on any change to these. If you must change them, every
    // published app needs a release afterwards.
    const [live, next] = byType(t, 'AWS::Lambda::WebFunctionEndpoint').map((r) => r.Properties);
    expect(live).toEqual({
      FunctionName: 'poof-proj-dev-form-filler-qa',
      EndpointName: 'live',
      EndpointType: 'HomeRegion',
      AuthType: 'IamAuth',
      RevisionWeights: [{ RevisionId: { 'Fn::GetAtt': ['QaPlaceholder', 'RevisionId'] }, Weight: 100 }],
      ScalingConfig: { MaxEnvironments: 10 },
    });
    expect(next).toEqual({ ...live, EndpointName: 'next' });
    const changed = synth({ runtime: 'lambda', services: [{ name: 'web', port: 8080, env: { A: 'b' }, secrets: ['OTHER'] }] });
    for (const type of ['AWS::Lambda::WebFunctionEndpoint', 'AWS::Lambda::WebFunctionRevision']) {
      expect(byType(changed, type).map((r) => r.Properties)).toEqual(byType(t, type).map((r) => r.Properties));
    }
    expect(byType(t, 'AWS::Lambda::WebFunctionRevision')[0].Properties).toEqual({
      FunctionName: 'poof-proj-dev-form-filler-qa',
      Description: 'placeholder until the first release',
      BuildConfig: {
        CodeConfig: { S3Object: { Bucket: { Ref: expect.stringContaining('codebucket') }, Key: '_poof/placeholder.zip' } },
        RuntimeConfig: { Runtime: 'nodejs24.x' },
      },
      ServiceConfig: {
        ExecutionRoleArn: { 'Fn::GetAtt': [expect.stringContaining('QaRole'), 'Arn'] },
        TelemetryConfig: { LoggingConfig: { LogGroup: '/poof-projects/dev/lambda/form-filler-qa' } },
      },
    });
  });

  it("lets only this environment's CloudFront address call the function", () => {
    t.hasResourceProperties('AWS::Lambda::ResourcePolicy', {
      PolicyDocument: {
        Statement: [
          Match.objectLike({
            Principal: { Service: 'cloudfront.amazonaws.com' },
            Action: 'lambda:InvokeWebFunctionEndpoint',
            Resource: { 'Fn::GetAtt': ['QaEndpointlive', 'EndpointArn'] },
            Condition: {
              StringEquals: {
                'aws:SourceAccount': env.account,
                'aws:SourceArn': { 'Fn::Join': ['', ['arn:aws:cloudfront::111111111111:distribution/', { Ref: Match.stringLikeRegexp('^QaSite') }]] },
              },
            },
          }),
        ],
      },
    });
    t.hasResourceProperties('AWS::CloudFront::Distribution', {
      DistributionConfig: Match.objectLike({
        Origins: [
          Match.objectLike({
            DomainName: { 'Fn::GetAtt': ['QaEndpointlive', 'DomainName'] },
            OriginAccessControlId: Match.anyValue(),
            CustomOriginConfig: Match.objectLike({ OriginProtocolPolicy: 'https-only' }),
          }),
        ],
        // AllViewerExceptHostHeader: with the visitor's Host, Lambda answers 404
        DefaultCacheBehavior: Match.objectLike({
          OriginRequestPolicyId: 'b689b0a8-53d0-40ab-baf2-68738e2966ac',
          FunctionAssociations: [Match.objectLike({ EventType: 'viewer-request' })],
        }),
      }),
    });
  });

  it("gives each environment a bounded role for its own secrets only; prod can't read QA's", () => {
    const roles = byType(t, 'AWS::IAM::Role');
    expect(roles.map((r) => r.Properties.RoleName)).toEqual(['poof-proj-dev-form-filler-qa', 'poof-proj-dev-form-filler-prod']);
    for (const r of roles) expect(JSON.stringify(r.Properties.PermissionsBoundary)).toContain('policy/poof-projects-lambda-boundary-dev');
    const [qa, prod] = byType(t, 'AWS::IAM::Policy').map((p) =>
      p.Properties.PolicyDocument.Statement.find((s: any) => s.Action === 'secretsmanager:GetSecretValue'),
    );
    const base = 'arn:aws:secretsmanager:eu-north-1:111111111111:secret:poof-projects/dev/form-filler';
    expect(qa.Resource).toEqual([`${base}/ANTHROPIC_API_KEY-??????`, `${base}/qa/ANTHROPIC_API_KEY-??????`]);
    expect(prod.Resource).toBe(`${base}/ANTHROPIC_API_KEY-??????`);
    expect(JSON.stringify(json)).not.toMatch(/"Action":"\*"|"Resource":"\*"/);
  });

  it("takes away QA's access to the keys prod uses once QA has its own, and changes nothing else", () => {
    const own = synth(onLambda, 'form-filler', undefined, true).toJSON().Resources;
    const before = t.toJSON().Resources;
    const changed = Object.keys(before).filter((k) => JSON.stringify(before[k]) !== JSON.stringify(own[k]));
    expect(changed).toHaveLength(1);
    const read = own[changed[0]].Properties.PolicyDocument.Statement.find((x: any) => x.Action === 'secretsmanager:GetSecretValue');
    expect(read.Resource).toBe('arn:aws:secretsmanager:eu-north-1:111111111111:secret:poof-projects/dev/form-filler/qa/ANTHROPIC_API_KEY-??????');
  });

  it('keeps logs for 30 days', () => {
    expect(byType(t, 'AWS::Logs::LogGroup').map((g) => [g.Properties.LogGroupName, g.Properties.RetentionInDays])).toEqual(
      ['qa', 'prod'].flatMap((e) => ['', '.local'].map((s) => [`/poof-projects/dev/lambda/form-filler-${e}${s}`, 30])),
    );
  });

  it('moves one address at a time, and keeps what the other still needs', () => {
    const origins = (tpl: Template) =>
      byType(tpl, 'AWS::CloudFront::Distribution').map((d) =>
        d.Properties.DistributionConfig.Origins[0].OriginAccessControlId ? 'lambda' : 'ec2',
      );
    const start = synth(onLambda, 'form-filler', { qa: 'ec2', prod: 'ec2' });
    const half = synth(onLambda, 'form-filler', { qa: 'lambda', prod: 'ec2' });
    expect(origins(start)).toEqual(['ec2', 'ec2']);
    expect(origins(half)).toEqual(['lambda', 'ec2']);
    expect(origins(t)).toEqual(['lambda', 'lambda']);
    for (const x of [start, half]) {
      x.resourceCountIs('AWS::ECR::Repository', 1);
      x.resourceCountIs('AWS::Lambda::WebFunction', 2);
    }
    // The addresses themselves stay: browsers keep what they saved under them.
    const ids = (tpl: Template) => Object.keys(tpl.findResources('AWS::CloudFront::Distribution'));
    expect(ids(t)).toEqual(ids(synth(webOnly)));
    // And back again.
    const back = synth(webOnly, 'form-filler', { qa: 'ec2', prod: 'lambda' });
    expect(origins(back)).toEqual(['ec2', 'lambda']);
    back.resourceCountIs('AWS::Lambda::WebFunction', 2);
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

import { CfnOutput, CliCredentialsStackSynthesizer, Duration, RemovalPolicy, SecretValue, Stack, type StackProps, Tags } from 'aws-cdk-lib';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { DEPLOY_ENVS, type DeploySpec, secretNames } from '@poof/manifest';
import type { Construct } from 'constructs';
import {
  ORIGIN_HEADER,
  PROJECT_HEADER,
  PROJECT_TAG,
  platformOriginDomainParam,
  platformOriginSecretName,
  projectParamPrefix,
  projectRepoName,
  projectSecretPrefix,
  QA_SECRET_UNSET,
} from './names.js';

export interface ProjectStackProps extends StackProps {
  stage: string;
  project: string;
  /** A validated `deploy:` section; this stack is built from it and nothing else. */
  spec: DeploySpec;
}

/** SSM standard parameters hold 4 KB. */
const MAX_SPEC_BYTES = 4096;

/**
 * One published project (D37, §4.6): the v1 building blocks only. The containers
 * themselves run on the shared projects host and aren't CloudFormation resources;
 * the host reads the spec and env URLs this stack writes to SSM.
 */
export class ProjectStack extends Stack {
  constructor(scope: Construct, id: string, props: ProjectStackProps) {
    // Deployed by the apply CodeBuild project with its own credentials and the restricted
    // CloudFormation execution role (--role-arn), not through the CDK bootstrap roles,
    // whose execution role is an administrator. The stack has no assets to publish.
    super(scope, id, { synthesizer: new CliCredentialsStackSynthesizer(), ...props });
    const { stage, project, spec } = props;
    if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(project)) throw new Error(`invalid project name: ${project}`);

    Tags.of(this).add(PROJECT_TAG, project);
    Tags.of(this).add('poof:stage', stage);
    Tags.of(this).add('poof:managed-by', 'poof-projects');

    const params = projectParamPrefix(stage, project);
    const secrets = projectSecretPrefix(stage, project);

    // Images: built by the build CodeBuild project, pulled by the projects host.
    const repo = new ecr.Repository(this, 'Images', {
      repositoryName: projectRepoName(stage, project),
      imageTagMutability: ecr.TagMutability.IMMUTABLE,
      imageScanOnPush: true,
      lifecycleRules: [{ maxImageCount: 20, description: 'keep the last 20 releases for rollback' }],
      removalPolicy: RemovalPolicy.DESTROY,
      emptyOnDelete: true,
    });

    // Secrets the app asks for. CloudFormation fills them with a random placeholder;
    // the owner sets the real value in Poof, and later stack updates leave it alone.
    for (const name of secretNames(spec)) {
      new secretsmanager.Secret(this, `Secret${name}`, {
        secretName: `${secrets}/${name}`,
        description: `${project}: ${name}, set by the owner in Poof`,
        generateSecretString: { passwordLength: 32, excludePunctuation: true },
        removalPolicy: RemovalPolicy.DESTROY,
      });
      // An optional value for QA only (D41). Until it's set, QA uses the shared one above.
      new secretsmanager.Secret(this, `QaSecret${name}`, {
        secretName: `${secrets}/qa/${name}`,
        description: `${project} qa: ${name}, set by the owner in Poof`,
        secretStringValue: SecretValue.unsafePlainText(QA_SECRET_UNSET),
        removalPolicy: RemovalPolicy.DESTROY,
      });
    }

    const originDomain = ssm.StringParameter.valueForStringParameter(this, platformOriginDomainParam(stage));
    const originSecret = SecretValue.secretsManager(platformOriginSecretName(stage)).unsafeUnwrap();

    for (const env of DEPLOY_ENVS) {
      const Env = env === 'qa' ? 'Qa' : 'Prod';

      // Each environment's Postgres container gets its own password.
      if (spec.postgres) {
        new secretsmanager.Secret(this, `${Env}DbPassword`, {
          secretName: `${secrets}/${env}/db-password`,
          description: `${project} ${env}: Postgres password (Poof-managed)`,
          generateSecretString: { passwordLength: 32, excludePunctuation: true },
          removalPolicy: RemovalPolicy.DESTROY,
        });
      }

      // The environment's public address. No domain yet (D37): one distribution each.
      const distribution = new cloudfront.Distribution(this, `${Env}Site`, {
        comment: `poof ${stage} ${project} ${env}`,
        priceClass: cloudfront.PriceClass.PRICE_CLASS_100,
        httpVersion: cloudfront.HttpVersion.HTTP2_AND_3,
        defaultBehavior: {
          origin: new origins.HttpOrigin(originDomain, {
            protocolPolicy: cloudfront.OriginProtocolPolicy.HTTP_ONLY,
            httpPort: 80,
            readTimeout: Duration.seconds(60),
            customHeaders: { [ORIGIN_HEADER]: originSecret, [PROJECT_HEADER]: `${project}.${env}` },
          }),
          viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
          allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
          cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
          originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER,
        },
      });
      const url = `https://${distribution.distributionDomainName}`;

      new ssm.StringParameter(this, `${Env}Url`, {
        parameterName: `${params}/${env}/url`,
        stringValue: url,
        description: `${project} ${env}: public address`,
      });
      new CfnOutput(this, `${Env}SiteUrl`, { value: url });
    }

    // What the host runs. Release tags are written per environment by Poof, not here,
    // so a stack update never changes what's live.
    const specJson = JSON.stringify({ project, ...spec });
    if (Buffer.byteLength(specJson) > MAX_SPEC_BYTES) {
      throw new Error(`deploy spec is ${Buffer.byteLength(specJson)} bytes; the limit is ${MAX_SPEC_BYTES}`);
    }
    new ssm.StringParameter(this, 'Spec', {
      parameterName: `${params}/spec`,
      stringValue: specJson,
      description: `${project}: validated deploy spec`,
    });

    new CfnOutput(this, 'RepositoryUri', { value: repo.repositoryUri });
  }
}

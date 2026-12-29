import { CfnOutput, CliCredentialsStackSynthesizer, Duration, RemovalPolicy, SecretValue, Stack, type StackProps, Tags } from 'aws-cdk-lib';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { DEPLOY_ENVS, type DeployEnv, type DeployRuntime, type DeploySpec, runtimeOf, secretNames } from '@poof/manifest';
import type { Construct } from 'constructs';
import {
  LAMBDA_ENDPOINTS,
  LAMBDA_PLACEHOLDER_KEY,
  LAMBDA_RUNTIME,
  lambdaBoundaryName,
  lambdaFunctionName,
  lambdaLogGroupName,
  lambdaRoleName,
  ORIGIN_HEADER,
  PROJECT_HEADER,
  PROJECT_TAG,
  platformCodeBucketParam,
  platformLambdaOacParam,
  platformOriginDomainParam,
  platformOriginSecretName,
  platformViewerHostFnParam,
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
  /**
   * Which runtime each environment's address points at; the spec's by default. It differs while an
   * app moves to another runtime: an address moves only once the app is released there (D43).
   */
  serving?: Record<DeployEnv, DeployRuntime>;
  /** QA has a value of its own for every secret, so its role can't read the ones prod uses (D44). */
  qaOwnSecrets?: boolean;
}

/** SSM standard parameters hold 4 KB. */
const MAX_SPEC_BYTES = 4096;

/** Bounds the bill of a public address. One environment serves many requests at once. */
const MAX_LAMBDA_ENVIRONMENTS = 10;

/**
 * One published project (D37, §4.6): the v1 building blocks only. An app on `ec2` runs in
 * containers on the shared projects host, which aren't CloudFormation resources; the host reads
 * the spec and env URLs this stack writes to SSM. An app on `lambda` (D43) has a Web Function per
 * environment here; Poof adds a revision per release and moves traffic to it.
 */
export class ProjectStack extends Stack {
  constructor(scope: Construct, id: string, props: ProjectStackProps) {
    // Deployed by the apply CodeBuild project with its own credentials and the restricted
    // CloudFormation execution role (--role-arn), not through the CDK bootstrap roles,
    // whose execution role is an administrator. The stack has no assets to publish.
    super(scope, id, { synthesizer: new CliCredentialsStackSynthesizer(), ...props });
    const { stage, project, spec } = props;
    const runtime = runtimeOf(spec);
    const serving = props.serving ?? { qa: runtime, prod: runtime };
    const uses = (r: DeployRuntime) => runtime === r || serving.qa === r || serving.prod === r;
    if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(project)) throw new Error(`invalid project name: ${project}`);

    Tags.of(this).add(PROJECT_TAG, project);
    Tags.of(this).add('poof:stage', stage);
    Tags.of(this).add('poof:managed-by', 'poof-projects');

    const params = projectParamPrefix(stage, project);
    const secrets = projectSecretPrefix(stage, project);

    // Images: built by the build CodeBuild project, pulled by the projects host.
    if (uses('ec2')) {
      const repo = new ecr.Repository(this, 'Images', {
        repositoryName: projectRepoName(stage, project),
        imageTagMutability: ecr.TagMutability.IMMUTABLE,
        imageScanOnPush: true,
        lifecycleRules: [{ maxImageCount: 20, description: 'keep the last 20 releases for rollback' }],
        removalPolicy: RemovalPolicy.DESTROY,
        emptyOnDelete: true,
      });
      new CfnOutput(this, 'RepositoryUri', { value: repo.repositoryUri });
    }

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

    // Requests to the host carry a secret header; requests to Lambda are signed by CloudFront.
    const hostOrigin = (env: DeployEnv) =>
      new origins.HttpOrigin(ssm.StringParameter.valueForStringParameter(this, platformOriginDomainParam(stage)), {
        protocolPolicy: cloudfront.OriginProtocolPolicy.HTTP_ONLY,
        httpPort: 80,
        readTimeout: Duration.seconds(60),
        customHeaders: {
          [ORIGIN_HEADER]: SecretValue.secretsManager(platformOriginSecretName(stage)).unsafeUnwrap(),
          [PROJECT_HEADER]: `${project}.${env}`,
        },
      });
    const platformParam = (name: string) => ssm.StringParameter.valueForStringParameter(this, name);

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

      const web = uses('lambda') ? this.webFunction(env, props, secrets) : undefined;
      const onLambda = serving[env] === 'lambda' ? web : undefined;

      // The environment's public address. No domain yet (D37): one distribution each.
      const distribution = new cloudfront.Distribution(this, `${Env}Site`, {
        comment: `poof ${stage} ${project} ${env}`,
        priceClass: cloudfront.PriceClass.PRICE_CLASS_100,
        httpVersion: cloudfront.HttpVersion.HTTP2_AND_3,
        defaultBehavior: {
          origin: onLambda
            ? new origins.HttpOrigin(onLambda.live.attrDomainName, {
                protocolPolicy: cloudfront.OriginProtocolPolicy.HTTPS_ONLY,
                readTimeout: Duration.seconds(60),
                originAccessControlId: platformParam(platformLambdaOacParam(stage)),
              })
            : hostOrigin(env),
          viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
          allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
          cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
          // Lambda needs its own name in Host; the function passes the visitor's on, and the app's
          // startup shim puts it back (infra/lambda-runtime).
          originRequestPolicy: onLambda
            ? cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER
            : cloudfront.OriginRequestPolicy.ALL_VIEWER,
          functionAssociations: onLambda && [
            {
              eventType: cloudfront.FunctionEventType.VIEWER_REQUEST,
              function: cloudfront.Function.fromFunctionAttributes(this, `${Env}ViewerHost`, {
                functionName: 'viewer-host',
                functionArn: platformParam(platformViewerHostFnParam(stage)),
              }),
            },
          ],
        },
      });
      if (web) {
        new lambda.CfnResourcePolicy(this, `${Env}CloudFrontOnly`, {
          resourceArn: web.fn.attrFunctionArn,
          policyDocument: {
            Version: '2012-10-17',
            Statement: [
              {
                Effect: 'Allow',
                Principal: { Service: 'cloudfront.amazonaws.com' },
                Action: 'lambda:InvokeWebFunctionEndpoint',
                Resource: web.live.attrEndpointArn,
                Condition: {
                  StringEquals: {
                    'aws:SourceAccount': this.account,
                    'aws:SourceArn': `arn:aws:cloudfront::${this.account}:distribution/${distribution.distributionId}`,
                  },
                },
              },
            ],
          },
        });
      }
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
  }

  /** One environment's Web Function, with its role and logs. */
  private webFunction(env: DeployEnv, { stage, project, spec, qaOwnSecrets }: ProjectStackProps, secrets: string) {
    const Env = env === 'qa' ? 'Qa' : 'Prod';
    const name = lambdaFunctionName(stage, project, env);
    const arn = (service: string, resource: string) => `arn:aws:${service}:${this.region}:${this.account}:${resource}`;

    const group = lambdaLogGroupName(stage, project, env);
    const groups = [group, `${group}.local`].map(
      (logGroupName, i) =>
        new logs.LogGroup(this, `${Env}Logs${i ? 'Local' : ''}`, {
          logGroupName,
          retention: logs.RetentionDays.ONE_MONTH,
          removalPolicy: RemovalPolicy.DESTROY,
        }),
    );

    // The app's code holds this role's credentials, so the role reads this app's secrets and
    // nothing else, and prod can't read QA's. QA reads the shared ones only while some have no
    // QA value: fixes run on QA before anyone has reviewed them (D44). The boundary caps it whatever is written here.
    const role = new iam.Role(this, `${Env}Role`, {
      roleName: lambdaRoleName(stage, project, env),
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      description: `${project} ${env}: reads its own secrets, writes its own logs`,
      permissionsBoundary: iam.ManagedPolicy.fromManagedPolicyName(this, `${Env}Boundary`, lambdaBoundaryName(stage)),
    });
    role.addToPolicy(
      new iam.PolicyStatement({
        actions: ['logs:CreateLogStream', 'logs:PutLogEvents'],
        resources: [group, `${group}.local`].map((g) => arn('logs', `log-group:${g}:*`)),
      }),
    );
    const names = secretNames(spec).flatMap((n) => (env === 'prod' ? [n] : qaOwnSecrets ? [`qa/${n}`] : [n, `qa/${n}`]));
    if (names.length) {
      role.addToPolicy(
        new iam.PolicyStatement({
          actions: ['secretsmanager:GetSecretValue'],
          // Secrets Manager adds six random characters to the name.
          resources: names.map((n) => arn('secretsmanager', `secret:${secrets}/${n}-??????`)),
        }),
      );
    }

    const fn = new lambda.CfnWebFunction(this, `${Env}Function`, { functionName: name });
    const placeholder = new lambda.CfnWebFunctionRevision(this, `${Env}Placeholder`, {
      functionName: name,
      description: 'placeholder until the first release',
      buildConfig: {
        codeConfig: {
          s3Object: {
            bucket: ssm.StringParameter.valueForStringParameter(this, platformCodeBucketParam(stage)),
            key: LAMBDA_PLACEHOLDER_KEY,
          },
        },
        runtimeConfig: { runtime: LAMBDA_RUNTIME },
      },
      serviceConfig: {
        executionRoleArn: role.roleArn,
        telemetryConfig: { loggingConfig: { logGroup: group } },
      },
    });
    placeholder.addResourceDependency(fn);
    placeholder.node.addDependency(role, ...groups);

    // Poof moves the weights at each release (apps/api/src/publish/lambda-release.ts), outside
    // CloudFormation. Changing ANY property here makes CloudFormation write the weights again,
    // which takes every app back to the placeholder until its next release. A test pins them.
    const [live, next] = [LAMBDA_ENDPOINTS.live, LAMBDA_ENDPOINTS.next].map((endpointName) => {
      const e = new lambda.CfnWebFunctionEndpoint(this, `${Env}Endpoint-${endpointName}`, {
        functionName: name,
        endpointName,
        endpointType: 'HomeRegion',
        authType: 'IamAuth',
        revisionWeights: [{ revisionId: placeholder.attrRevisionId, weight: 100 }],
        scalingConfig: { maxEnvironments: MAX_LAMBDA_ENVIRONMENTS },
      });
      e.addResourceDependency(fn);
      return e;
    });
    next.addResourceDependency(live);
    new CfnOutput(this, `${Env}RoleArn`, { value: role.roleArn });
    return { fn, live };
  }
}

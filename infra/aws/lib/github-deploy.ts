import { CfnOutput, Stack } from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Construct } from 'constructs';

export interface GithubDeployProps {
  stage: 'dev' | 'prod';
  /** owner/name of the GitHub repo allowed to deploy. */
  repo: string;
  /**
   * GitHub's numeric owner and repo ids. Repos created after 2026-07-15 get OIDC tokens with an
   * immutable subject, `repo:OWNER@OWNER_ID/REPO@REPO_ID:...`, which can't be matched by a renamed
   * or re-registered repo. Passed in at deploy time (never stored in the repo).
   */
  ownerId: string;
  repoId: string;
  /** Only workflows running on this branch may assume the role. */
  branch: string;
  /** The EC2 host the workflow rolls releases out to (SSM Run Command). */
  hostInstanceArn?: string;
}

/**
 * Lets GitHub Actions deploy Poof without stored AWS keys (D35): GitHub's OIDC token is exchanged
 * for short-lived credentials of a role that trusts ONLY pushes to `branch` of `repo`. Pull
 * requests (including from forks) run on refs/pull/* and can't assume it.
 *
 * `cdk deploy` goes through the CDK bootstrap roles, so this role can change anything the stack
 * can: protecting `branch` (PRs + required CI) is part of the security boundary.
 */
export class GithubDeploy extends Construct {
  constructor(scope: Construct, id: string, props: GithubDeployProps) {
    super(scope, id);
    const { stage } = props;
    const [owner, name] = props.repo.split('/');
    if (!/^\d+$/.test(props.ownerId) || !/^\d+$/.test(props.repoId)) throw new Error('GitHub owner/repo ids must be numeric');
    const stack = Stack.of(this);
    const arn = (service: string, resource: string) => `arn:aws:${service}:${stack.region}:${stack.account}:${resource}`;

    // One per account; created here because the project has no other GitHub integration.
    const provider = new iam.OidcProviderNative(this, 'GithubOidc', {
      url: 'https://token.actions.githubusercontent.com',
      clientIds: ['sts.amazonaws.com'],
    });

    const role = new iam.Role(this, 'Role', {
      roleName: `poof-github-deploy-${stage}`,
      description: `GitHub Actions deploys of Poof (${props.repo}@${props.branch})`,
      assumedBy: new iam.WebIdentityPrincipal(provider.oidcProviderArn, {
        StringEquals: {
          'token.actions.githubusercontent.com:aud': 'sts.amazonaws.com',
          'token.actions.githubusercontent.com:sub': `repo:${owner}@${props.ownerId}/${name}@${props.repoId}:ref:refs/heads/${props.branch}`,
        },
      }),
    });

    const statements: iam.PolicyStatement[] = [
      new iam.PolicyStatement({
        sid: 'CdkBootstrapRoles',
        actions: ['sts:AssumeRole'],
        resources: [`arn:aws:iam::${stack.account}:role/cdk-hnb659fds-*-${stack.account}-${stack.region}`],
      }),
      new iam.PolicyStatement({ sid: 'EcrLogin', actions: ['ecr:GetAuthorizationToken'], resources: ['*'] }),
      new iam.PolicyStatement({
        sid: 'PushPoofImages',
        actions: [
          'ecr:BatchCheckLayerAvailability',
          'ecr:BatchGetImage',
          'ecr:CompleteLayerUpload',
          'ecr:DescribeImages',
          'ecr:GetDownloadUrlForLayer',
          'ecr:InitiateLayerUpload',
          'ecr:PutImage',
          'ecr:UploadLayerPart',
        ],
        resources: ['api', 'shell', 'factory'].map((n) => arn('ecr', `repository/poof-${n}-${stage}`)),
      }),
      new iam.PolicyStatement({
        sid: 'ReadDeployParams',
        actions: ['ssm:GetParameter'],
        resources: [arn('ssm', `parameter/poof/${stage}/*`)],
      }),
      new iam.PolicyStatement({
        sid: 'WriteReleaseParams',
        actions: ['ssm:PutParameter'],
        resources: [arn('ssm', `parameter/poof/${stage}/host/release`), arn('ssm', `parameter/poof/${stage}/deploy/*`)],
      }),
      new iam.PolicyStatement({
        sid: 'FindHost',
        actions: ['ec2:DescribeInstances', 'ssm:DescribeInstanceInformation', 'ssm:GetCommandInvocation'],
        resources: ['*'],
      }),
    ];
    if (props.hostInstanceArn) {
      statements.push(
        new iam.PolicyStatement({
          sid: 'RollOutToHost',
          actions: ['ssm:SendCommand'],
          resources: [props.hostInstanceArn, `arn:aws:ssm:${stack.region}::document/AWS-RunShellScript`],
        }),
        new iam.PolicyStatement({
          sid: 'KeepHostDiskOnTermination',
          actions: ['ec2:ModifyInstanceAttribute'],
          resources: [props.hostInstanceArn],
        }),
      );
    }
    statements.forEach((s) => role.addToPolicy(s));

    new CfnOutput(stack, 'GithubDeployRoleArn', { value: role.roleArn });
  }
}

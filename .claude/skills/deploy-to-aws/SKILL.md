---
name: deploy-to-aws
description: Take a containerizable web app from an empty AWS project to a deployed, monitored service with CI/CD, the way Poof itself is hosted. Covers AWS project setup (new AWS experience, single Region), CDK bootstrap, ARM container images, a single EC2 host behind CloudFront with a locked origin, deploy scripts, GitHub Actions deploys through OIDC (no stored keys), alarms and self-healing, plus a troubleshooting table of failures we actually hit. Use when asked to deploy, host or publish a repo on AWS, to set up CI/CD to AWS from GitHub, or when an AWS/CDK/OIDC deploy fails. The "Make a repo deployable" section is the only part that applies inside the Poof factory (repo changes only, no AWS access).
---

# Deploy to AWS: from AWS project to deployed service

The proven path, distilled from hosting Poof (decisions D34–D36 in `docs/SYSTEM_DESIGN.md`). The
reference implementation lives in this repo, so read those files and don't rewrite them from memory:

| Piece | Reference |
|---|---|
| Host: EC2 + CloudFront + secrets + backups | `infra/aws/lib/host.ts` |
| GitHub OIDC deploy role | `infra/aws/lib/github-deploy.ts` |
| Alarms + self-healing | `infra/aws/lib/monitoring.ts` |
| On-host runtime (containers, config, backup) | `infra/host/*.sh`, `infra/host/Caddyfile.tmpl` |
| Deploy scripts | `scripts/deploy-host.sh`, `scripts/deploy-factory.sh`, `scripts/lib/aws.sh` |
| CI/CD | `.github/workflows/ci-cd.yml` |
| Dockerfiles (npm workspaces, Prisma, Next.js) | `apps/api/Dockerfile`, `apps/shell/Dockerfile` |

When something fails, check `references/troubleshooting.md` first. Each entry there cost a deploy
cycle to find.

## Ground rules

- **Never put secrets or identifiers in a public repo**: no credentials, account IDs, full ARNs,
  emails, GitHub numeric IDs or IP addresses. Resolve them at deploy time (`sts get-caller-identity`,
  CI env vars, SSM) and keep generated files that contain them (`cdk.context.json`, `outputs.*.json`)
  gitignored. Scan the diff before every commit.
- **New AWS experience projects have one Region.** Create every Regional resource there. Global
  CloudFront is fine. No Lambda@Edge, no StackSets, no cross-Region anything. App Runner isn't
  available in eu-north-1. CloudFront's metrics only exist in us-east-1, so monitor from the project
  Region instead (an outside-in health-check Lambda).
- **No long-lived AWS keys anywhere.** Use instance roles on the host and GitHub OIDC in CI.
- **Always `cdk diff` before deploying a stateful change**, and read every "may be replaced".
- **Ask before outward-facing or costly steps**: pushing, changing GitHub settings, creating
  billable resources, subscribing emails.

## Phase 0: AWS access

1. Sign in with `aws login` and a named profile. Confirm the Region (AWS Settings → project →
   Additional info, or `~/.aws/config`).
2. `aws freetier get-account-plan-state`: on FREE, check the service is on the free-plan list before
   designing around it.
3. If calls that used to work suddenly get Access Denied, ask about the spend limit before changing
   anything.

## Phase 1: CDK app

1. `npx cdk bootstrap aws://<account>/<region> --profile <p>` (once per account and Region).
2. **Don't put `"profile"` in `cdk.json`.** CI has no such profile, and the CLI then ignores the
   OIDC credentials. Pass `--profile` explicitly from local scripts.
3. Stack `env.account` comes from an explicitly resolved account (`POOF_AWS_ACCOUNT` from
   `sts get-caller-identity`, see `scripts/lib/aws.sh`), falling back to `CDK_DEFAULT_ACCOUNT`.
4. Parametrize by stage (`-c stage=dev`). Tag everything.

## Phase 2: Container images

Use the rules in `templates/Dockerfile.node` (annotated):
- Build for `linux/arm64` (Graviton is cheaper). Run as non-root, with `HOST=0.0.0.0`.
- npm workspaces: copy **every** workspace `package.json` before `npm ci` (it validates the whole
  lockfile), then install only the needed workspaces.
- Prisma 7 `prisma-client` generator: pin `importFileExtension = "js"` in the schema. Otherwise
  generation without `tsconfig.json` present emits `.ts` imports that crash at runtime.
- The app needs a cheap health endpoint that also checks its database (`/api/health` → `ok`).
- Long-lived streams (SSE) need a heartbeat (~20 s) behind CloudFront and other proxies.
- Tags are immutable in ECR: use `<git sha>-<UTC timestamp>`.

## Phase 3: Host (single EC2 behind CloudFront)

Copy the pattern in `infra/aws/lib/host.ts`; these are the parts that matter:
- **t4g.small**, Amazon Linux 2023, **AMI pinned**, with the AMI id stored in SSM (not only in a
  local file), so no deploy ever replaces the instance.
- Docker containers on a private network: Caddy (the only public port) → app(s) → Postgres, with
  data on the encrypted root disk.
- **Origin lock**: the security group allows only CloudFront's managed prefix list
  `com.amazonaws.global.cloudfront.origin-facing` (looked up at synth), **and** Caddy returns 403
  unless the secret `X-Poof-Origin` header (from Secrets Manager) is present.
- CloudFront: redirect to HTTPS, caching off by default (cache only `/_next/static/*`), all viewer
  headers and cookies forwarded, origin over HTTP to the EIP's public DNS name.
- **No SSH** (Session Manager only). **IMDSv2 with hop limit 2** so containers can use the role.
- Config is rendered at boot from SSM and Secrets Manager. Nothing secret goes in user data.
- **Termination protection on.** Keep the disk on termination with a one-off
  `aws ec2 modify-instance-attribute` call from the owner's machine, **not** through the CDK
  block-device mapping (there it shows as a possible instance replacement) and **not** from CI.
  The call is authorized against the root *volume* as well as the instance, and the volume's id
  isn't known to CDK. CI should only check the setting and warn.
- Daily `pg_dump` to a private S3 bucket with lifecycle expiry. dnf-automatic for security updates.

Never co-host untrusted or agent-written apps with a control plane whose role can read secrets.
Give them a separate host with an almost-empty role.

## Phase 4: Deploy script

As in `scripts/deploy-host.sh`:
1. Pin the per-machine values from SSM.
2. Run `cdk deploy`.
3. Copy owner-only config from local files (skipped in CI).
4. Build and push the images.
5. Write the release tag to SSM.
6. Wait for SSM registration, then roll out with SSM Run Command (`systemctl restart <svc>`).
7. Check the health endpoint **through CloudFront** and fail the script if it doesn't answer.

Order matters: anything that can fail *before* the image build (permissions, settings) stops the
release, so the host keeps the old version while CDK changes are already live. Keep optional or
one-off steps out of the critical path, or make them warn instead of fail.

The host-side runner (`infra/host/poof-up.sh`) is idempotent. It replaces a container only when the
image **ID** changes, and never touches the database container on a release.

Test the whole stack locally first: run the runner script against local images with a test config
and a different name prefix and port, and check 403 without the origin header, 200 with it, and SSE
through the proxy.

## Phase 5: CI/CD with GitHub Actions

1. CDK creates the GitHub OIDC provider (`token.actions.githubusercontent.com`, audience
   `sts.amazonaws.com`) and a deploy role.
2. **Trust exactly one branch with GitHub's immutable subject** (repos created after 2026-07-15):
   `repo:<owner>@<owner_id>/<repo>@<repo_id>:ref:refs/heads/main`. Take the ids from
   `GITHUB_REPOSITORY_OWNER_ID` / `GITHUB_REPOSITORY_ID` in CI and from the public GitHub API
   locally. Never hard-code them, and never loosen the condition with wildcards.
3. Role permissions: assume the four CDK bootstrap roles, push to the app's ECR repos, read
   `/<app>/<stage>/*` params, write the release param, `ssm:SendCommand` on the instance ARN plus
   `AWS-RunShellScript`, and describe and invocation reads.
4. Deploy the role once from a machine with working credentials (CI can't create its own trust).
5. Repo secret `AWS_DEPLOY_ROLE_ARN`: paste it exactly, on one line.
6. Workflow (`.github/workflows/ci-cd.yml`): tests on every PR and push; the deploy job only on
   pushes to `main`, on an ARM runner, with `permissions: id-token: write` and a non-cancelling
   concurrency group.
7. Protect `main` (PR + required checks). The deploy role can change anything in the stack, so
   branch protection is part of the security boundary.

"Green" means the **Deploy** job is green and its last line says the release is live. A green test
job alone means nothing. Verify the release param, the image tags, `docker ps` on the host and the
health endpoint.

## Phase 6: Alarms and self-healing

Copy `infra/aws/lib/monitoring.ts`:
- an SNS topic, with the email subscribed outside the repo (`scripts/subscribe-alerts.sh`);
- reboot on `StatusCheckFailed_Instance`, recover on `StatusCheckFailed_System`;
- an outside-in health-check Lambda every 5 minutes, with missing data treated as breaching;
- service error and throttle alarms;
- 30-day retention on log groups that services create as never-expiring.

On the host: Docker health checks plus a heal timer that restarts unhealthy containers (Docker only
restarts containers that exit). Adding a health check to an existing database container recreates
it once, which is safe while its data lives on a host volume.

Right after creation, expect the schedule's first invocation to fail (the invoke permission is
still propagating) and the site alarm to show ALARM for ~10 minutes (missing data is treated as
breaching). Both clear on their own. Check the `AWS/Events` FailedInvocations metric and the
Lambda's log before debugging further.

## Make a repo deployable (factory scope: repo changes only)

Inside the Poof factory the agent has **no AWS access**. It only changes the repo, through a PR:
1. A `Dockerfile` following `templates/Dockerfile.node` (ARM-friendly, non-root, listens on
   `0.0.0.0:$PORT`).
2. A health endpoint (`GET /health` or the framework's equivalent) that returns 200 only when the
   app and its database work.
3. A `.dockerignore` that excludes `node_modules`, `.git`, `.env*` and build output.
4. `poof.yaml` with `runtime.port` and `runtime.health` set.
5. A smoke test that builds the image and hits the health endpoint.
6. No secrets in the repo. Required env vars are listed in `poof.yaml` / `.env.example`, without values.

Poof's control plane does the build, push, deploy and verification.

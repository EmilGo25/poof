# Poof

Personal gateway and software factory for private AI projects. See [`docs/SYSTEM_DESIGN.md`](docs/SYSTEM_DESIGN.md) for the design and [`journal.md`](journal.md) for every decision made so far.

## Layout

```
apps/shell        Next.js shell, http://localhost:4000 (projects, settings, later: runs, approvals, widget)
apps/api          NestJS + Prisma API, http://localhost:4001 (auth, project registry; later: factory orchestrator)
packages/manifest poof.yaml schema (zod) + port allocation
infra/aws         CDK: artifacts bucket, factory ECR repo, AgentCore runtime role (eu-north-1)
```

## Prerequisites

- Node ≥ 22, Docker
- AWS CLI v2 with the `poof` profile: `aws login --profile poof` (credentials last 12 h and renew for up to 90 days)

## First run

```bash
npm install
npm run db:up                                  # Postgres on 127.0.0.1:5433
cp apps/api/.env.example apps/api/.env         # set POOF_OWNER_GITHUB_LOGIN to your GitHub login
(cd apps/api && npx prisma migrate deploy)
npm run dev                                    # API :4001 + shell :4000
```

Then open http://localhost:4000:

1. **Create GitHub App.** Poof sends GitHub an app manifest. GitHub creates a private app named `poof-<your-login>` and returns its credentials, which Poof stores in `~/.poof/github-app.json` (mode 600, never in the repo).
2. GitHub then asks where to **install** the app. Choose the repositories Poof should manage (at least `form-filler`).
3. **Continue with GitHub** to log in. Only `POOF_OWNER_GITHUB_LOGIN` is allowed in.
4. **Register project**, then pick `form-filler`. It gets prod `:3010` and QA `:3011`.

## Tests

```bash
npm test                                       # unit tests: manifest, API, CDK assertions
npm run test:e2e -w @poof/api                  # API e2e against the poof_test database (needs db:up)
```

## AWS

The whole path (AWS project → CDK → host → CI/CD → alarms), with every failure we hit, is captured
in the Claude Code skill `.claude/skills/deploy-to-aws/`.

Deploys normally go through CI (merge to `main`) or `scripts/deploy-host.sh`. By hand, name the profile
(cdk.json deliberately has none, so CI can use its own credentials):

```bash
cd infra/aws
npx cdk diff --profile poof
npx cdk deploy PoofCore-dev --profile poof
```

# Poof — Decision Journal

An append-only log of decisions, newest at the bottom. Each entry says what was decided, why, and what it affects. The current design is in [`docs/SYSTEM_DESIGN.md`](docs/SYSTEM_DESIGN.md). Its decisions table (§1.1) uses the same D-numbers.

---

## 2026-12-24 — Session 1: from idea to phase 0

### Starting point: the vision
Poof is a personal gateway for private AI projects:
- **R1 Gateway:** a home page that lists the projects; picking one opens its UI.
- **R2 Chat:** a chat that uses the projects as tools through MCP wrappers.
- **R3 Factory:** a shared software factory. It drives the owner's authenticated coding model (Claude Code on a Claude subscription first) through the full SDLC, with human approval, through to production deploy.
- **R4 Poof widget:** a fixed circle injected into every project. It opens a mini factory ("poof") scoped to that project.
- **R5:** runs on AWS Bedrock AgentCore.
- **R6:** supports mobile.

### Research: prior art (design v0.1)
Researched open-source projects with similar ideas. Nothing combines all four pillars. What we borrow:
- **OpenHands:** event-stream model of a run, sandboxed runtime.
- **Open SWE (LangChain):** the PR as the approval surface, a safety-net PR, iterating by comment.
- **vibe-kanban:** task/attempt model, local worktree and process management.
- **claudecodeui, Happy/HAPI:** mobile UX for Claude Code sessions and push approvals. claudecodeui is AGPL, so ideas only.
- **stagewise, react-grab:** in-app element picker and page-context capture. This is the model for the poof widget.
- **AWS sample "Claude Code on AgentCore":** worker image with Claude Code + Agent SDK + git, and a microVM per session.
- **ContextForge, mcp-gateway-registry:** MCP federation (kept as a fallback reference).
- **Backstage:** per-project catalog manifest, which became `poof.yaml`.

Core architecture choices in v0.1:
- One factory engine behind three entry points: shell, chat and widget.
- An SDLC state machine with human gates.
- A Claude subscription token (`claude setup-token` → `CLAUDE_CODE_OAUTH_TOKEN`), with `ANTHROPIC_API_KEY` unset so it doesn't take precedence.
- Projects own their CI/CD; Poof only merges and promotes.

Flagged a policy risk: Anthropic expects subscription auth to be *individual use*. Products for others should use API keys. → Resolved by D1.

### Review #1 (design v0.2)
- **D1 — Single user (owner only) for the POC.** Keeps subscription use within individual-use terms and simplifies auth.
- **D2 — Hosting on Render, a subdomain per project.** *(Superseded the same day by D2′ below.)*
- **D3 — GitHub first, behind a `GitProvider` abstraction**, so GitLab can be added later.
- **D4 — A project opens on its own origin**, not embedded in an iframe. Iframes break many apps' auth and cookies.
- **D5 — Merged PRs go to a dev/QA environment and must pass tests there before prod.** This added a third gate: prod promotion.
- **D6 — AWS AgentCore Gateway** (managed) for MCP, rather than a self-hosted gateway.
- **D7 — AWS from the start.** No AWS-free local mode.

### Review #2 (design v0.3)
- **D2′ — Localhost only for now, ports instead of subdomains.** Consequences:
  - Everything AWS-side talks to the laptop outbound only: a WebSocket stream to the runtime, polling GitHub instead of webhooks.
  - QA and prod are local instances managed by a process supervisor (`LocalTarget`).
  - QA e2e tests run locally, because AWS can't reach localhost.
  - Real mobile use waits for hosting.
- **D8 — The run state machine lives in the Poof API + Postgres**, not Step Functions. One source of truth, and no cross-cloud callbacks.
- **D9 — Login with GitHub.** One GitHub App handles both owner login and per-repo installation tokens for the factory.
- **D10 — Existing projects have no tests.** Each project gets a *bootstrap run* that adds `poof.yaml`, Playwright smoke tests and the widget tag. Until then a smoke-crawl fallback is used.
- **D11 — Existing projects only.** No "create project" flow yet.
- **D12 — Prod promotion always needs manual approval in the POC.**

### Review #3 (design v0.4)
- **D13 — One AWS account (project) now**, split into dev and prod when we move to hosting. CDK stacks are parametrized by stage from day 1 so the split stays cheap.
- **D14 — Some projects need docker compose.** `LocalTarget` supports `process`, `compose` and `hybrid` runtimes:
  - each environment is its own compose project (`-p poof-<project>-<env>`);
  - a generated override resets host ports (`!reset`);
  - each environment gets its own `.env` under `~/.poof/secrets`.
- **D15 — Stack follows the owner's recent repos** (form-filler, blindbench, prompt-craft-arena): Next.js + Tailwind + shadcn for the shell, NestJS + Prisma for the API, npm workspaces, pg-boss for jobs (no Redis). Observed: prompt-craft-arena already has Playwright and Vitest, so the bootstrap run must detect and reuse existing tests.
- Explained the **local tool bridge** for chat on localhost: tool calls are sent back to the local API, which runs them.

### Review #4 (design v0.5)
- **D16 — Chat on localhost uses the local tool bridge.**
- **D17 — The chat orchestrator is LangGraph (Python) on AgentCore Runtime.** The chat is an agentic system in its own right.
  - Why Python: `AgentCoreMemorySaver` (`langgraph-checkpoint-aws`) is Python-only. We need a checkpointer in AWS because local Postgres is unreachable from AWS.
  - The tool bridge is implemented with LangGraph `interrupt()` and `Command(resume=…)`. Confirmation cards use the same mechanism.
  - Later, the bridge is replaced by an MCP client pointed at AgentCore Gateway.
  - The factory stays on the Claude Agent SDK.
  - Constraint: the Claude subscription token can't be used from LangChain.
- **D18 — Pilot project: form-filler** (Next.js, process runtime, no DB). Its `start` script hard-codes `-p 3000`, so Poof overrides the port.

### Review #5 (design v0.6)
- **D19 — The chat model is Claude on Bedrock** (`ChatBedrockConverse`), authenticated with the runtime's IAM role. The factory keeps the subscription, and that's where most tokens go.
- **D20 — QA and prod share project secrets for now** (e.g. one `ANTHROPIC_API_KEY`). The layout already supports separate keys later.
- **D21 — form-filler ports:** prod `:3010`, QA `:3011`; `:3000` stays free for dev.
- Default taken: e2e tests mock the LLM; one `@live` test runs in QA before the prod gate.

### AWS setup
- **D22 — AWS Region `eu-north-1`, CLI profile `poof`.**
  - The project uses the *new AWS experience*. A service control policy denies other Regions (verified: AgentCore in `eu-central-1` → explicit deny).
  - Verified: AgentCore Runtime answers in `eu-north-1`, and Bedrock offers Claude through `eu.*` and `global.*` inference profiles. We use `eu.*` to keep data in the EU.
  - The project is on the FREE plan: $100 credits until 2027-06-24. Bedrock, AgentCore, ECR, S3, CodeBuild, CloudFormation, Secrets Manager, KMS and CloudWatch are all on the free-plan list.
  - IAM Identity Center is **not** available, so local credentials come from `aws login` (12 h, renewable for 90 days).
- Installed AWS CLI v2.44.8 and the AWS Agent Toolkit (AWS MCP server in `~/.claude.json` with `AWS_MCP_PROXY_PROFILES=poof`). Added the AWS new-experience rules to `CLAUDE.md`.
- **Guidance level for the agent: MEDIUM** (saved in `CLAUDE.md`).
- Open item: actually calling Claude on Bedrock (model access on the free plan) still needs to be verified.

### Process
- **D23 — Keep this journal.** Every decision is appended here with its date and rationale. `docs/SYSTEM_DESIGN.md` is updated when a decision changes the design.
- **Phase 0 started** on branch `phase-0`.

### Phase 0 build (2026-12-24)
Implementation decisions made while building phase 0:
- **Toolchain versions** (newer than the agent's training data, so taken from the official generators):
  - Next.js 16.5 with Cache Components, React 19.3, Tailwind 4.
  - shadcn/ui in its `base-nova` style, which uses Base UI and the `cn` package.
  - NestJS 12 (ESM only).
  - **Prisma pinned to 7.10.1.** The Prisma CLI is at 8.0.1 but `@prisma/client` is still 7.10.1, so the two are pinned together. It uses `prisma.config.ts` and the `@prisma/adapter-pg` driver adapter.
  - npm 11's `allowScripts`: approved only `prisma`, `@prisma/engines` and `esbuild`. Denied `fsevents` (it ships prebuilt).
- **Removed NestJS Observe** from the Nest scaffold. It sends telemetry to an external service, and the design uses AgentCore Observability and OTel.
- **Poof's Postgres listens on host port 5433**, so it doesn't clash with projects that use 5432 in their own compose files (e.g. blindbench).
- **The GitHub App is created with GitHub's app-manifest flow** (`/setup/github-app`): one click instead of manual app settings.
  - Credentials go in `~/.poof/github-app.json` (mode 600).
  - Permissions: metadata read, contents write, pull requests write, checks, statuses and actions read.
  - Webhooks are inactive (localhost, D2′).
  - The owner is identified by `POOF_OWNER_GITHUB_LOGIN`.
- **No Octokit.** A thin `fetch`-based GitHub client signs app JWTs (RS256) with `node:crypto`, mints installation tokens (cached until 5 min before expiry) and reads files.
- **Sessions:** an opaque random token in the `__poof_sid` cookie (HttpOnly, SameSite=Lax). Only its SHA-256 is stored in Postgres, with a 30-day TTL. OAuth redirects are CSRF-protected with a state cookie compared in constant time.
- **The API binds to 127.0.0.1 only.** CORS allows only the shell origin, with credentials.
- **Project registration** reads `poof.yaml` from the repo if present: its ports and icon are used and the project is marked bootstrapped. Otherwise ports are allocated from 3010/3011 in steps of 10, and the bootstrap state is `pending`.
- **API e2e tests use a separate `poof_test` database** (created if missing, then `prisma migrate deploy`). Prisma refuses `migrate reset` when an AI agent runs it, which is a good guard, so the tests are non-destructive.
- **AWS (CDK):**
  - Bootstrapped the project account in `eu-north-1` and deployed **`PoofCore-dev`**: an artifacts S3 bucket (TLS-only, no public access, 90-day expiry on `runs/`), the ECR repo `poof-factory-dev` (immutable tags, scan on push), and the IAM role `poof-agent-runtime-dev`.
  - The role can be assumed only by `bedrock-agentcore.amazonaws.com` from this account and Region. It can call Bedrock only for `eu.anthropic.*` inference profiles.
  - The AgentCore runtimes themselves come in phase 1, once the worker image exists.
  - No AWS Budgets resource: the project's spend limit is managed in AWS Settings.
- **Open item:** calling Bedrock currently returns *"Your account is currently being verified"* (new AWS project). Retry later. Phase 1's chat isn't affected yet.

### Phase 0 complete (2026-12-24)
- The owner created the GitHub App **`poof-emilgo25`** through the manifest flow (credentials in `~/.poof/github-app.json`, mode 600) and installed it on `form-filler`.
- Logged in with GitHub, which created an owner session for `EmilGo25`. Registered **form-filler**: prod `:3010`, QA `:3011`, bootstrap `pending`.
- **Exit criterion met:** log in with GitHub → see projects → open one on its port.
- **Bedrock status update:** account verification has finished, and two new blockers showed up:
  1. Claude Haiku 4.5 and Sonnet 4.6 return *"Model use case details have not been submitted for this account"*. Anthropic models need a **one-time usage form**, submitted by the owner in the Bedrock console. It asks for company and use-case details.
  2. **Claude Sonnet 5 and Opus 5** return *"not available for this account"*, with `agreementAvailability: NOT_AVAILABLE`. This may be a FREE-plan restriction; re-check after the usage form.

  If the newest models stay unavailable, **D19 falls back to Claude Sonnet 4.6 on Bedrock (`eu.anthropic.claude-sonnet-4-6`)** for the chat orchestrator. The factory isn't affected, because it uses the Claude subscription.

### Phase 1 build: factory core (2026-12-24)
- **Bedrock retest (17:35):** the use-case form went through. The error changed from `ResourceNotFoundException` to **`ThrottlingException: Too many tokens per day, please wait before trying again.`** for `eu.anthropic.claude-sonnet-4-6` in eu-north-1. Per the owner's rules this counts as "any other error": stopped retrying and reported it. Nothing in AWS was changed. Poof now shows it as a separate `quota` status. Chat (phase 2) depends on it; the factory does not.
- **D24, SSE instead of WebSocket for the worker.** No mid-run human prompts in phase 1, so the agent runs with `permissionMode: dontAsk` and a fixed tool allowlist (Read/Write/Edit/Glob/Grep/Bash/TodoWrite). `git push`, `git remote`, `gh` and web tools are denied.
- **D25, the Claude token lives in Secrets Manager** (`poof/dev/claude-oauth-token`), created by CDK with a placeholder. Poof Settings writes it with `PutSecretValue`; only the runtime role can read it. The AgentCore Identity vault is skipped for now.
- **D26, PUBLIC network mode** for the dev runtime, with IAM inbound auth.
- **D27, the code gate is always on.** Approve = squash-merge and delete the branch; reject = close the PR. Changes made on GitHub are picked up by a 30-second poll (no webhooks on localhost).
- **No plan gate in phase 1.** It comes with the WebSocket transport.
- **Worker credential hygiene:**
  - The GitHub token is minted per run and scoped to the one repo.
  - It is removed from `.git/config` after the clone and used only for the final push.
  - All command output is redacted for both tokens.
  - The agent process gets only the Claude token.
- **Commits are authored as the app bot** (`poof-emilgo25[bot]`), so GitHub attributes them to Poof.
- **Runs interrupted by an API restart are marked `failed`.** Resuming them is out of scope for phase 1.
- The worker image is ARM64 (`node:22-bookworm-slim` + git), runs as non-root, and is about 1.2 GB because of the bundled Claude Code binary. Deployed with `scripts/deploy-factory.sh` (build → ECR → `cdk deploy -c factoryImageTag=…`).

### Phase 1 exit criterion met (2026-12-24)
- The owner saved the Claude token in Poof Settings, which wrote it to Secrets Manager. Two runs on form-filler went through AgentCore end to end:
  - "change the background color to red": **PR #1 squash-merged from Poof** (`4d44640`). The first verify failed because the repo's `lint` script called `next lint`, which Next.js 16 removed. In its fix round the agent switched the script to `oxlint`. Cost equivalent $0.31.
  - "return to white background": PR #2 passed verify on the first try and was approved and merged (`af2ddfd`). Cost equivalent $0.10.
- **Exit criterion met:** prompt in the shell → merged PR on a real repo.
- **Fix:** the worker image set `NODE_ENV=production`, and it leaked into repo commands. `npm ci` can then skip devDependencies, and Next.js warns about a non-standard NODE_ENV. Repo commands now run with `NODE_ENV` removed (`childEnv()`), and the image no longer sets it.
- **Observed:** the agent fixes broken tooling it finds along the way (the lint script). That is useful, but it goes beyond the request. The PR summary calls it out, so the code gate catches it. Consider a "stay in scope" setting later.

### Agent connections and per-project policy (2026-12-24)
- The owner asked for real authentication and authorization for the coding agent. Options and trade-offs were discussed: guided sign-in, a connections manager, per-project authorization. The owner chose the recommendation: **pluggable agents + connections manager + per-project limits now, guided sign-in later**.
- **D28, pluggable agents.**
  - In the worker: a `CodingAgent` interface (`agents/factory/src/agents`), with Claude Code as its first implementation.
  - In the API: an agent-kind registry describing each agent's sign-in methods.
  - Other agents (Codex, Gemini) were explicitly not added yet.
- **D29, connections.** Each connection is its own Secrets Manager secret (`poof/dev/agents/<id>`), created by the API. Postgres keeps only metadata: label, plan, status, set / tested / used dates.
  - The runtime role can read those secrets but not write or list them.
  - The invocation carries only the secret id.
  - "Test" runs a `check` phase on the worker: one Claude Code turn with no tools and no repo. It reports whether the subscription is used and which plan.
  - Delete schedules the secret for deletion with a 7-day recovery window. Revoking the token itself still happens on claude.ai.
  - The phase-1 token was imported automatically as the default connection. Its CDK-managed secret is kept and marked as not owned by Poof.
- **D30, per-project policy in the DB:** connection, max cost per run (the SDK's `maxBudgetUsd`, at API-price equivalent), max turns, and extra blocked tool rules. It deliberately isn't in `poof.yaml`, where the agent could raise its own limits through a PR.
- **D31, guided sign-in deferred.** Claude subscriptions have no official third-party OAuth, so it would mean scripting the CLI's interactive `setup-token` flow, which is fragile. The benefit is also small, because the token is long-lived.
- Runs now record which connection they used and whether they were billed to the subscription (`authSubscription`). The run page shows both.

### Poof on Render (2026-12-24)
- The owner set up a Render web service and asked for its settings. Poof was built for localhost only (D2), so it needed changes first. The owner chose:
  - **an access key for a limited IAM user**, over Roles Anywhere or keeping AWS calls local;
  - **two services + Render Postgres**, over one service or a blueprint.
- **D32:**
  - The shell proxies `/api/*` to the API's Render internal address (`POOF_API_INTERNAL_URL`), so browser, cookies and OAuth callbacks all use the shell's origin. Compression is off when proxying, so the run SSE stream isn't buffered.
  - The API listens on `HOST` (Render: `0.0.0.0`; local stays `127.0.0.1`).
  - The GitHub App credentials come from a Render secret file (`POOF_GITHUB_APP_FILE`).
  - CDK adds the IAM user `poof-render-dev` with no access key. Its permissions: manage `poof/dev/agents/*` secrets, read and write the legacy token secret, invoke `poof_factory_dev-*`, and call Bedrock Claude for the status check. The owner creates the key in the console and puts it straight into Render.
  - Node is pinned to 26 (`.node-version`).
- Verified locally:
  - the Render build commands;
  - a production shell build proxying `/api/*` (health, 401, OAuth redirect and `Set-Cookie` all pass through);
  - all API tests.
- **Connection check on AgentCore worked** ("poof ok", cost equivalent $0.03, 50 s including cold start). It showed that tokens from `claude setup-token` don't report a plan name, so the auth line said "NOT a Claude subscription" even though it was one (OAuth token, no API key, first-party API). Fixed: an OAuth token source now counts as a subscription, with the plan shown as "plan not reported".

### Security review and fixes before hosting (2026-12-24)
- The owner asked whether Poof was safe to deploy and whether it had been checked deeply. Honest answer: no deep review had been done, only targeted measures. A focused review found:
  1. **The public setup callback could replace the GitHub App credentials.** A stranger could run GitHub's manifest flow with their own app and point it at the callback. **Fixed:** the callback refuses when an app exists (409), and the setup routes return 404 when `POOF_SETUP_ENABLED=false` (hosted).
  2. **The owner was matched by GitHub login.** A login can be renamed and then registered by someone else. **Fixed:** the owner is matched by numeric id (`POOF_OWNER_GITHUB_ID`, required) at login, and the guard rejects any session for another id.
  3. **Repo install and verify scripts inherited the worker's AWS role credentials**, which can read Poof's secrets. **Fixed:** `childEnv()` strips AWS credential variables, container-credential endpoints and known token variables. The worker now logs the names (not values) of the credential variables AgentCore provides, to confirm nothing else exposes them.
  4. **Accepted risk:** the agent's Bash can read `CLAUDE_CODE_OAUTH_TOKEN`, and the worker has open egress, so a prompt injection could exfiltrate it. The full fix is VPC mode plus an egress allowlist proxy, which costs money. Revisit when the factory runs untrusted input.
  5. **Fixed:** baseline security headers on the API (nosniff, frame deny, no-referrer, no-store, no x-powered-by) and on the shell (CSP, frame deny, nosniff, referrer and permissions policy, HSTS when hosted).
  6. **Not changed:** `npm audit` reports 4 high findings, all inside the Prisma CLI (`effect`, `mysql2`), not reachable at runtime. Upgrade Prisma when fixed. The long-lived Render AWS key is mitigated by least privilege, rotation and Render 2FA.
- **Follow-up on 3, the fix is only partial.** After deploying, the worker's startup log showed that AgentCore passes **no credential env vars** into the container (only `AWS_EXECUTION_ENV` and `AWS_DNS_SUFFIX`). The role's credentials must come from a metadata endpoint inside the microVM, and any process can query it. Stripping env vars is still right, but repo and dependency code can still get the role's credentials, and with them read Poof's agent secrets.
  - Treated as part of the accepted risk in 4.
  - Options to close it later: run repo commands as a separate user with the metadata address blocked (needs root or NET_ADMIN at container start, unclear if AgentCore allows it), VPC mode with egress control, or narrowing the role to only the secret of the run's connection.
- Connection check after the deploy: the auth line now correctly reads "Claude subscription (plan not reported)"; cost equivalent $0.03.
- Recommended next: an independent review that doesn't start from these conclusions.

### Poof moves from Render to AWS EC2 (2026-12-24)
- The owner asked why use Render if it runs on AWS anyway, and whether AWS would be cheaper. Research (eu-north-1 prices from Lightsail's API and AWS's public EC2 price file):
  - Render ≈ $20/mo (2 Starter services + Basic Postgres) and needs a long-lived AWS key.
  - One EC2 t4g.small with everything in Docker + CloudFront ≈ $18/mo, no key (instance role).
  - Lightsail ≈ $29/mo; ECS Fargate + ALB + RDS ≈ $45–50/mo; Amplify + Lambda would need the orchestrator redesigned.
  - App Runner is not available in eu-north-1.
- **The owner chose the single EC2 server. D34**, supersedes D32:
  - Caddy, shell, API and Postgres 17 run in Docker on a t4g.small with a pinned AL2023 AMI.
  - CloudFront in front gives HTTPS on `*.cloudfront.net`. The origin accepts only CloudFront's prefix list plus a secret header.
  - No SSH: Session Manager only. IMDSv2 with hop limit 2, so containers can use the role.
  - Config comes from SSM and Secrets Manager at boot. Releases are immutable ECR tags, rolled out with SSM Run Command (`scripts/deploy-host.sh`).
  - Daily `pg_dump` to S3 (30 days). dnf-automatic installs security updates.
- The Render IAM user was removed (it had no access keys); the instance role carries the same statements. This closes the "long-lived AWS key" risk from the security review.
- Built and checked locally before deploying:
  - Dockerfiles for the API and shell.
  - The whole stack running locally: no or wrong origin header → 403; shell, API health through the proxy, setup → 404, CSP and HSTS all correct.
- Fixes found on the way:
  - Prisma's generated client imported `.ts` files when `tsconfig.json` wasn't present at generate time; the import extension is now pinned in the schema.
  - The run SSE stream now sends a heartbeat every 20 s, so CloudFront (60 s idle timeout) and other proxies keep it open.
  - The container runner compares image IDs, not tags.

### CI/CD for Poof (2026-12-24)
- There was no CI and no CD: deploys were `scripts/deploy-host.sh` run by hand. The owner chose:
  - **create `main`** from phase-1 as the default branch; merging to `main` deploys;
  - **fully automatic** deploys after CI passes, no approval step.
- **D35:**
  - `.github/workflows/ci-cd.yml` runs typecheck, lint, unit tests and API e2e on every PR and push. PRs also build the three ARM images.
  - Pushes to `main` deploy on an ARM runner: the factory image only when its code changed, then `deploy-host.sh`.
  - GitHub OIDC → role `poof-github-deploy-dev`, trusted only for pushes to `main` of the Poof repo. No AWS keys in GitHub.
- **Found while preparing it:** the pinned host AMI and the factory image tag lived only in gitignored local files. A deploy from CI would have deleted the factory runtime and replaced the host, losing its database. Both now live in SSM (`/poof/<stage>/deploy/`) and are mirrored into the local files before `cdk deploy`.
- `cdk.context.json` stays gitignored (its lookup keys contain the account ID); CI does the prefix-list lookup through the CDK lookup role.
- The deploy role can change anything the stack can, so branch protection on `main` is part of the security boundary.
- **First CI deploy failed:** "The web identity token provided could not be validated." The repo was created after 2026-07-15, so GitHub issues OIDC tokens with the immutable subject `repo:OWNER@OWNER_ID/REPO@REPO_ID:ref:...`. The trust policy only matched the old name-only form. The role now trusts exactly the immutable subject, which a renamed or re-registered repo can't match. Per the repo rule, the numeric ids are not stored in the repo: CI takes them from `GITHUB_REPOSITORY_OWNER_ID`/`GITHUB_REPOSITORY_ID`, and local deploys read them from GitHub's public API (`scripts/lib/aws.sh`). `bin/poof.ts` refuses to synth without them, so a deploy can't silently drop the condition.
- **Root cause of the OIDC failures:** the `AWS_DEPLOY_ROLE_ARN` secret value. After the owner re-entered it, sign-in worked. (Diagnosis note: STS checks the token signature before it looks at the role, so a wrong role or account can't be told apart with forged tokens; read-only probes did rule out the provider, thumbprint and TLS chain.)
- **Next CI failure:** `cdk deploy` failed with `StackAccountRegionNotSpecified`. The CDK CLI didn't set `CDK_DEFAULT_ACCOUNT` in CI, and the CloudFront prefix-list lookup needs a concrete account. `scripts/lib/aws.sh` now resolves the account with `sts get-caller-identity` (`POOF_AWS_ACCOUNT`), and `bin/poof.ts` prefers it. Checked that the deploy role may assume all four CDK bootstrap roles (lookup, deploy, file and image publishing).
- **Actual cause of both CDK failures in CI:** `infra/aws/cdk.json` (from phase 0) set `"profile": "poof"`. GitHub's runner has no such profile, so the CDK CLI ignored the OIDC credentials in the environment. It couldn't resolve the account (the earlier `StackAccountRegionNotSpecified`) and then reported "no credentials have been configured". Reproduced locally by hiding the AWS config files; removing the setting fixed it. Local commands now pass `--profile poof` explicitly (the deploy scripts already did). The explicit `POOF_AWS_ACCOUNT` stays as a guard.

### Alarms and self-healing (2026-12-24)
- The owner asked what happens if the EC2 server goes down. Before this change:
  - crashed containers restarted (Docker) and a reboot restarted the stack (systemd);
  - AWS hardware faults were recovered by EC2's default automatic recovery;
  - but a hung OS or a hung container stayed down, and nothing alerted anyone.
- The owner chose alerts to their GitHub account email and keeping the disk. **D36:**
  - an SNS topic, with the email subscribed outside the repo;
  - reboot and recover alarms on the host;
  - an outside-in `/api/health` check every 5 minutes from a Lambda in eu-north-1;
  - AgentCore SystemErrors, Errors and Throttles alarms;
  - 30-day retention on the runtime log groups;
  - Docker health checks plus a heal timer on the host;
  - termination protection.
- **Caught by `cdk diff` before shipping:** setting `DeleteOnTermination: false` in the instance's block device mapping showed the host as "may be replaced", which would lose the database. The disk setting moved to `deploy-host.sh` (EC2 `modify-instance-attribute`, idempotent, with retries for IAM propagation). The rerun diff showed only an in-place change to termination protection.
- Container health checks were verified locally: API, shell and Postgres all reported healthy.
- **First alarms deploy failed after a successful `cdk deploy`:** `UnauthorizedOperation` for `ec2:ModifyInstanceAttribute` on the root **volume** ARN. Changing `DeleteOnTermination` is authorized against the attached volume too, and the deploy role only had the instance. (My IAM simulation pointed at an SCP, but it only evaluated the instance ARN; the owner's log showed the real denial.) The script stopped before building, so nothing was released. Fix: the setting persists on the instance, so the owner applies it once locally; CI only checks it and warns. The unused deploy-role permission was removed rather than widened to volumes, whose id CDK doesn't know.

### deploy-to-aws skill (2026-12-24)
- The owner asked for a Publish feature for registered repos, and for a skill that captures the path from an empty AWS project to a deployed service. They chose: **skill first, then Publish**, and **no domain for now** (each published project gets its own CloudFront address).
- `.claude/skills/deploy-to-aws/`:
  - `SKILL.md`: the phases (AWS access, CDK, images, host, deploy script, CI/CD, alarms). It points to this repo's files as the reference implementation, so nothing is duplicated.
  - `references/troubleshooting.md`: every failure hit while hosting Poof (symptom, cause, check, fix) and a debugging order.
  - `templates/Dockerfile.node`.
- A "Make a repo deployable" section is the only part meant for the factory agent: repo changes through a PR, no AWS access. Poof's control plane keeps the build and deploy.

### D37: Publish design (2026-12-24)
- The owner chose the **"agent proposes, code applies"** approach over giving the agent AWS write access through MCP. Reason: apps differ, so an agent should analyze them, but agent-made AWS changes would bypass review, `cdk diff` and cost control, and expose AWS to prompt injection from repo content. The agent writes a Dockerfile, health endpoint and a closed `deploy:` spec in a PR; Poof maps it to vetted CDK building blocks (v1: web service, Postgres, secrets), shows the diff and cost, and applies after the owner approves.
- **No LangGraph for Publish:** the agent loop is the Claude Agent SDK on AgentCore, and the approval waits stay in Poof's Postgres-backed orchestrator. LangGraph stays in the chat. Upgrade path for the waits: Lambda Durable Functions callbacks (the AWS counterpart to LangGraph's `interrupt()`), once Poof runs more than one API instance.
- Checked that every service Publish needs is on the project's free plan (CodeBuild, CloudFormation, Budgets, EventBridge, Step Functions, RDS, AgentCore, CloudFront).
- The owner asked for **a dedicated UI showing every stage from start to deployed**: a per-project Publish page with a live pipeline view, per-stage logs, the approval panel, live status and history with rollback.
- No domain yet: one CloudFront distribution per project on a separate projects host. Pilot: form-filler.
- **QA environments:** the owner chose a **QA environment per project as another container** on the projects host (separate container, network and database; own CloudFront address), over throwaway per-PR Lambda MicroVMs. Merges go to QA, e2e runs there, and the owner promotes the same image to prod. MicroVMs stay an option for later.
- **GitHub App step in Publish:** Poof's own GitHub App (manifest flow) covers repo access, so v1 only checks that it's installed on the project repo and offers **Install on this repo**. Projects that use GitHub themselves get an `integrations.github_app` block in v2: after Apply, when the QA and prod addresses exist, Poof builds a manifest with both callback URLs, the owner confirms on GitHub, and the credentials go straight into the project's secrets. Providers without a manifest flow get guided setup (`integrations.oauth`). This generalizes the lesson from Poof's own move to AWS: callback URLs only exist after deploy.
- **D37 open questions settled by the owner (2026-12-25):** (1) project stacks are applied by a separate CodeBuild project, so the power to create infrastructure never sits on Poof's server; (2) migrations are a visible stage that Poof runs from the new image before the swap, with a `pg_dump` before every prod migration.

### Publish v1, step 1: spec and catalog (2026-12-25)
- `packages/manifest/src/deploy.ts`: the `deploy:` schema. Every object is strict, so unknown keys (including v2 blocks like `integrations`) are errors. Limits: exactly one public service, memory 128–1024 MiB, at most 20 secrets, build paths must stay inside the repo, env and secret names can't collide with each other or with names Poof sets (`PORT`, `DATABASE_URL`, `POOF_*`).
- `infra/projects`: a separate CDK app that builds one project's stack from its validated spec and nothing else: image repository, one secret per declared name (random placeholder until the owner sets it), a Postgres password per environment, a CloudFront distribution per environment (routed by an `X-Poof-Project` header plus the platform's origin secret), and SSM params for the spec and both URLs. It never writes release params, so a stack update can't change what's live. A test pins the allowed resource types to the catalog.
- **Per-project budget dropped from the stack:** CDK's validation reports that `AWS::Budgets::Budget` isn't available as a CloudFormation type in eu-north-1, and the project can't create resources in us-east-1. Cost per project stays visible through the `poof:project` tag. D37 updated.

### Publish v1, step 2: projects platform (2026-12-25)
- New stack `PoofProjects-<stage>` (`infra/aws/lib/projects-platform.ts`), deployed with Poof's own stacks:
  - **Projects host**: a t4g.small separate from Poof's, HTTP from CloudFront only, IMDSv2 with hop limit **1** so project containers can't use the instance role. Its role can pull project images and read project config, and nothing of Poof's.
  - **Build** (CodeBuild, ARM, privileged for docker): builds from a source zip Poof uploads, so no GitHub token reaches CodeBuild. Its role can only push project images, and iptables blocks the build containers from the credentials and metadata endpoints.
  - **Apply** (CodeBuild): checks out Poof's public repo at the deployed commit and runs `cdk diff/deploy/destroy` for one project stack, passing **poof-projects-cfn**, a CloudFormation role limited to the catalog's services (ECR, Secrets Manager, SSM, CloudFront; no IAM), able to change only distributions tagged as project-made, and denied writes to the platform's own secret and params. Project stacks use the CLI-credentials synthesizer, so the CDK bootstrap's admin execution role is never used for them.
  - **poof-projects-control**: the managed policy Poof's API gets (start builds and applies, read their logs, upload sources and specs, release to the host through SSM Run Command, set project secrets). The core stack attaches it by name.
  - Alarms: host reboot/recover, and an outside-in check of every released project environment.
- Host scripts (`infra/projects-host`): release with a zero-downtime swap (the new container must pass its health check before Caddy switches), migrations in a one-off container, a backup before every prod migration, heal and daily backups. `test/local-smoke.sh` runs them against local Docker: 16 checks pass.
- Found by the smoke test: Caddy on Docker's default network can't resolve container names, so it runs on its own named network and joins each project network.
- **Apply job test (diff only, form-filler sample spec):** checkout, build and synth worked, but the CDK CLI couldn't upload the template to the bootstrap's file-assets bucket (`exists, but we dont have access to it`), so diff fell back to a template comparison and a real deploy would have failed. Fix: the apply role gets object read/write on that one bucket (no deletes, no bootstrap roles). Also dropped `--no-color`, which npm on CodeBuild's Node 22 seems to consume (`Unknown option(s): --`), in favour of `FORCE_COLOR=0`. The projects host's disk was set to survive termination from the owner's machine.

### Publish v1, step 3: orchestrator (2026-12-25)
- `apps/api/src/publish`: Publish, release and rollback runs. The stage graph is declared as data (`graph.ts`); the engine (`publish.service.ts`) advances each active run on a 5-second tick, and every stage either starts its work or checks on it. Waits (repo access, approval, secrets, promote) are stages in `waiting`; nothing waits in memory.
- **Resumable after a restart:** each stage stores the id of its AWS work (CodeBuild build, SSM command) in `run_stages.external`, so the API picks running stages up again instead of marking the run failed. Only the proposal's agent run restarts from the beginning if the API stops mid-run.
- Only the proposal stage is agentic: the factory agent gets a fixed prompt derived from the skill's "Make a repo deployable" section. Poof validates the resulting `deploy:` spec itself, uploads it for the apply job, and shows the owner the extracted `cdk diff` (account ids masked) before anything is created.
- As built, **Apply runs before Build** (the stack creates the image repository) and **Secrets** is a gate of its own. Release runs start on a new commit on a published project's default branch and skip preview, approval and apply when the spec is unchanged. Design §4.6 updated.
- New tables: `run_stages`, `releases`, `project_secrets` (names and when they were set; values only in Secrets Manager). `runs.kind` separates factory change runs from Publish runs.
- AWS names moved to `@poof/manifest/aws-names` so the API, the stacks and the host scripts share one definition.
- The API image now carries its own commit (`POOF_COMMIT` build arg): the apply job checks out the stack code at exactly that commit. Publish turns on when the projects platform exists.
- The apply job calls the workspace's pinned CDK CLI directly; `npx cdk` printed `Unknown option(s): --`.
- Tests: graph and diff extraction (unit), and an e2e run of a whole publish, a release on merge, a rejected promotion, a rollback, and a resume from the database, against a fake AWS and GitHub.

### Publish v1, step 3b: data protection (2026-12-25)
- The owner asked what happens to the data if a server is lost. The answer was "up to a day, from the S3 dumps", so they asked for hourly snapshots and a restore drill.
- `infra/aws/lib/snapshots.ts` (core stack): a Data Lifecycle Manager policy snapshots every instance tagged `poof:snapshots=hourly` each hour and keeps 48 (2 days). It covers both hosts with one policy; the projects host is tagged in its own stack. The DLM role uses AWS's managed service-role policy and trusts only this account. Two alarms go to the alerts topic: a failed snapshot, and no completed snapshot in 3 hours (missing data counts as breaching, so a disabled policy is noticed). About $1–2 a month.
- `scripts/restore-drill.sh`, run from the owner's machine:
  - restores the newest dumps into a throwaway local Postgres and compares row counts with the live database (counts only, the dump is deleted);
  - makes a volume from each host's newest snapshot, attaches it, mounts it read-only, checks the Postgres data directories are there, then deletes it.
- HOSTING.md has a Restore section covering a failed disk or bad data (replace the root volume from a snapshot), a lost server (new host, then copy the data from a snapshot volume or the dump) and a bad migration (the pre-migration dump or a snapshot).
- Found while writing the drill: the databases are bind mounts under `/var/lib/poof*`, not Docker volumes.

### Register any repo (2026-12-26)
- The owner couldn't see all their repos on the registration page: it listed only repos the Poof GitHub App is installed on, and the hosted app was installed on a few selected repos. They chose to have the page list everything and ask for access when needed, rather than installing the app on all repositories.
- GitHub doesn't let a GitHub App list private repos it isn't installed on, and documents no URL that preselects a repo on the installation page. So:
  - the page lists every repo the app can reach, plus the owner's own public repos it can't reach yet;
  - those show **Grant access**, which opens the app's installation settings on GitHub; the page polls until Poof can reach the repo, then finishes the registration;
  - a "Private repo not listed?" link opens the same settings, and the list refreshes when the owner comes back.
- The app's access stays limited to the repos the owner picks. New API route: `GET /projects/repo-access?repo=owner/name`.
- Also fixed the step 3b deploy: DLM accepts only letters, digits, spaces, `_` and `-` in a policy description. A test now checks it.

### Poof host disk full; deploys reported green (2026-12-26)
- After PR #15 the hosted API still lacked the new route. The rollout log on the host shows `no space left on device` while pulling the new shell image: `poof.service` failed and the previous release's containers kept serving.
- Two bugs hid it:
  - the rollout's SSM status came from its last command (`journalctl`), so a failed restart still showed Success;
  - the deploy then only checked that `/api/health` answered, which the old containers did.
- Cause of the full disk: each release is two images of several GB unpacked, and the host pruned only images older than 7 days. About eight deploys in one day filled the 20 GB root volume.
- Fixes:
  - `infra/host/deploy.sh` removes every image no container uses before pulling, and again after switching, so the host keeps one release (older ones can be pulled from ECR for a rollback);
  - the rollout command exits with `systemctl restart`'s status;
  - `/api/health` reports the commit the API was built from, and `scripts/deploy-host.sh` waits until it matches the deployed commit.
- While the disk was full, SSM commands on the host failed with status `AccessDenied` and no output.

### Publish v1, step 4: Publish page (2026-12-26)
- `/projects/<slug>/publish` in the shell:
  - the active run's pipeline, where each stage shows its status, detail, start time and duration, and expands to show its output;
  - approval panel: PR link, proposed spec, cdk diff, Approve and Reject;
  - promote panel: QA address, QA check, image, Promote to prod;
  - write-only secrets panel;
  - QA and prod addresses with the release each one runs;
  - history with Roll back to an earlier release;
  - Retry for a failed stage.
- Live updates come from the run's existing SSE stream (`status` events), with a 10-second poll as a fallback.
- The home tile and the project page show a publish badge (not published, deploying, live) that opens the page. When the Poof GitHub App can't reach the repo, the page shows Install on this repo.
- API: the overview now also returns repo access, each run's proposed spec, commit and image tag, and stages without their AWS job ids. The project list includes the publish state.
- Checked in the browser against seeded local data (an approval gate, then a promote gate), then removed the seed.
- Deferred: per-test e2e results, commits since prod, and project alarms on the page.

### Publish pilot, first failure: poof.yaml read as JSON (2026-12-26)
- The form-filler pilot's proposal step passed (PR #1 opened), then Preview failed: `Unexpected token 'd', "deploy: "... is not valid JSON`.
- GitHub returns a raw file read (`Accept: application/vnd.github.raw+json`) with that same media type, and the API's HTTP helper parsed any response whose type contained `json`. Raw reads are now kept as text, with a unit test. The e2e fake returned plain text, which is why the tests didn't catch it.

### Publish pilot, second failure: deploy-only poof.yaml rejected (2026-12-29)
- The pilot's second run opened proposal PR #4, then Preview failed: `poof.yaml is invalid: name: Invalid input: expected string, received undefined`.
- form-filler had no poof.yaml, so the agent created one with only a `deploy:` section, as the prompt asks. Preview validated it against the full manifest schema, where `name` is required. Publish never uses `name`: the uploaded spec takes the project's slug.
- Preview now reads only the `deploy:` section (`parseDeploySection` in `@poof/manifest`), with unit tests. The e2e fixture is now a deploy-only file, so the tests cover what the agent actually writes.

### Gateway links go to AWS once a project is live (2026-12-29)
- form-filler is the first project published to prod. The gateway card still opened `localhost:<port>`.
- The project list now returns an environment's CloudFront address, marked `hosted`, once Publish has a live release there. Until then it keeps the local port and its port probe. The card shows `prod · AWS` instead of `prod :<port>`, and Open and QA follow the same links.
- A live release counts as up. The page doesn't probe CloudFront on every load: the release's own health check and the host's heal timer cover that.

### Production logs in CloudWatch (D38) (2026-12-29)
- Asked: a logging platform to track and debug production errors, with SigNoz as the candidate.
- Found: container logs lived only on the two hosts, and a deploy deleted those of the release it replaced. Failed runs and publish stages were stored in the database but never logged, and 5xx `HttpException`s weren't logged either.
- Decided: CloudWatch, not SigNoz. SigNoz needs at least 4 GB of memory (the hosts have 2 GB) and brings its own ClickHouse and Postgres; its cloud starts at $49/month. Current log volume is a few MB a month, inside CloudWatch's free allowance. Revisit with several busy projects, or when requests need tracing across services.
- Owner's choice: 30-day retention, so "top errors" reaches back 30 days, not 3 months.
- Built:
  - Docker's `awslogs` driver on both hosts, non-blocking. Checked locally that containers start and `docker logs` works with CloudWatch unreachable.
  - JSON logs in the hosted API, with `errorType`, `fingerprint`, route, project, run and request id. Local development keeps the readable logger.
  - Alarm on API errors, and an errors dashboard.
- Caddy's error lines include request headers, so they would have copied the origin secret into CloudWatch. Both Caddy configs now drop headers and query strings.
- The first deploy restarts Poof's Postgres once (cleanly) to move its logs. Running project databases are left alone.

### Log shipping verified in production (2026-12-29)
- Two failed logins with a made-up code on the live site showed up as one grouped error, fired `poof-dev-api-errors`, and the alert email arrived. No secrets in the logs of either host.
- form-filler's QA container, re-released at the same version, ships its logs. A published project's app switches over at its next release, not only its database as first noted.

### Publish: Log check stage (D39) (2026-12-29)
- Asked: a step that checks whether critical and high failures are logged in a project being deployed.
- Owner's choices: check the app's code (not QA's runtime logs), and warn instead of blocking.
- Built: the proposal prompt asks the agent to review and add error logging and to end with a report in a fixed format; a `log_check` stage parses it; the approval panel lists it, and the promote panel repeats it when there are gaps. No readable report counts as a warning.
- Limits: it's the agent's own review, and it runs on the first publish only. form-filler and transcriptor are already published, so they haven't been checked.

### Self-healing for published projects (D40, design only) (2026-12-29)
- Asked: when an app crashes or hits a bug, Poof should find the cause in the logs, run Claude Code to fix it, test the fix, and take it through QA to prod, with the owner's review at the end as the only manual step.
- Decided: no separate service. An `incidents` module in Poof's API detects and groups errors; the existing factory worker and release pipeline do the rest.
- Decided: one approval for incident runs, after QA and before the merge, so unreviewed code never lands on the default branch. It replaces the separate code and prod gates for these runs only.
- Decided: fixes start with a "Fix this" button until worker egress is restricted and QA has its own secrets. Reason: log text can come from app visitors, and QA shares prod's keys today.
- Asked: a page with the history of fixes. Planned as `/fixes`: every incident with all its attempts, and the place where the review happens.
- Nothing is built yet. Design in `docs/SYSTEM_DESIGN.md` §4.7.

### Unpublish: take an app down and delete its AWS resources (2026-12-29)
- Decided with the owner:
  - one action for the whole app (QA and prod), not a lighter "take prod offline";
  - a final database backup before deleting, kept 30 days by the backups bucket's existing rule.
- New run kind `unpublish` with four stages:
  1. Delete AWS stack (`cdk destroy` through the apply job, which already supported it);
  2. Final backup;
  3. Take down;
  4. Clean up.
- Deleting the stack comes first. That removes CloudFront, so traffic and the site check stop before the backup and before any host data goes.
- The host's `poof-projects` command list is fixed in its user data, which only runs at first boot. So removal is `release <project> --remove`, which hands off to a new `remove.sh`, and the final backup is `backup <project>`. Neither replaces the projects host. The local smoke test covers both.
- Clean up deletes the per-environment release records, which live outside the stack. That's the only new permission for Poof's API: `ssm:DeleteParameter(s)` on `*/{qa,prod}/release`.
- The docs don't say whether a CloudFormation stack deletion removes a Secrets Manager secret at once or schedules it. Clean up checks each secret and reports any still present, because a scheduled secret would block republishing under the same name. To verify on the first real unpublish.
- The Publish page shows an Unpublish card (type the project name to confirm) when the project has a stack and no run is active. A finished unpublish shows as "Removed".

### Self-healing, part 1: detection and the Fixes page (D40) (2026-12-29)
- Built: the API reads the published projects' prod logs every minute, groups errors into incidents, and shows them on `/fixes`. "Fix this" starts a factory run with the error as context; every attempt stays in the incident's history.
- The status shown is derived from the runs and releases, not stored, so it can't disagree with them. An error seen again after its fix reached prod shows as "Came back".
- Log text goes in the run's context, never its prompt, because the prompt is copied into the PR. Known credential formats and emails are removed first.
- Prod only: errors on QA belong to the release being tested.
- The projects host now reports exited apps and failed health checks as log lines, so a crash without a stack trace also opens an incident.
- Poof's API gained one permission: reading the projects' log group.
- Found: prod apps released before D38 don't ship logs to CloudWatch yet. Each one starts at its next prod release.
- Not yet: notifications for new incidents, proof that the test fails without the fix, QA before the merge, automatic rollback, and automatic starts.

### Unpublish for partly deployed apps (2026-12-29)
- prompt-craft-arena couldn't be unpublished. Its stack existed and its image was built, but its publish run was waiting at the Secrets gate, and unpublish refused while any run was active. The page also only offered Unpublish once the project had a recorded spec, which Apply sets only on success.
- Unpublish now:
  - **cancels a run that waits on the owner** (approval, secrets, promote). Its waiting stage fails as "cancelled: the app was unpublished", Retry refuses it, and the cancel takes the run's in-process lock so a tick can't write "waiting" back over it;
  - **falls back to the spec of the last run that started Apply,** counting only runs since the last completed unpublish;
  - **still waits while a stage is running in AWS.**
- The overview returns `unpublish: {deployed, possible, reason}`, and the card shows a disabled button with the reason when needed. e2e covers the prompt-craft-arena case and an app with nothing in AWS.

### Remove a registered project from the gateway (2026-12-29)
- The gateway card gets a red X in its top-left corner that removes the project from Poof: its runs, history, secrets list and settings. The GitHub repo isn't touched, and the project can be registered again.
- Allowed only when nothing of the project is in AWS (never published, or unpublished). For a deployed app the X isn't shown; unpublish it first. While any run is in progress or waiting (factory PR awaiting approval, or a Publish run), the X is shown disabled with the reason.
- The existing `DELETE /projects/:id` route had no checks; it now refuses with 409. The "anything in AWS?" logic moved to `publish/deployed.ts`, shared by Unpublish and removal, and the project list returns `removable: {deployed, possible, reason}`.
- Local dev note: the API crashed on start because main's incidents migration hadn't been applied to the local database. Fixed with `prisma migrate deploy`.

### Separate QA secrets (D41) (2026-12-29)
- Decided by the owner: before self-healing puts unreviewed fixes on QA (part 3), QA gets its own keys. An app's fixes go to QA before the review only once all its QA values are set; until then it keeps two approvals.
- Built: the project stack has a second secret per name for QA, the Publish page has a "QA only" field under each secret, and the projects host uses the QA value once it's set. Until then QA keeps using the shared value, so nothing changes for existing apps.
- An unset QA secret holds a fixed marker instead of a random placeholder, so the host can tell the two apart. If the host can't read a QA secret for any other reason, the release stops instead of falling back to the prod key.
- Apps published earlier get their QA secrets with their next release, which asks for one extra approval of the AWS changes.

### Self-healing, part 2: the test proof (D40) (2026-12-29)
- Built: a fix for a production error needs a regression test that passes on the fix, fails on the old code, and passes on the fix again. The worker runs all three. Without proof, or with failing checks, no PR is opened and nothing is pushed.
- The agent names the test command itself, because most projects have no test setup (D10). It can't talk its way past the check: the same command has to give both results.
- For projects with no tests, the agent writes a standalone test for the runtime's built-in runner. Checked in the worker image with a TypeScript test and no framework.
- A test that fails on the old code only because something it imports is new is refused, with the reason sent back to the agent.
- Ordinary change runs are unchanged: they still open a PR when checks fail, marked as failing.
- A command that times out now takes everything it started down with it.
- Known limit: a fix that only updates a dependency can't be proven.

### Clips of production errors (D42) (2026-12-29)
- Decided by the owner: the incident page shows a clip of the error, made by replaying the bug, not by recording visitors.
- Built: after a fix is proven, the worker replays the error in a headless browser on the old code and on the fix, and records both. The incident page and the review show them side by side. If recording fails there's a screenshot, and if nothing can be shown, the reason.
- The clip exists only once a fix is proven, because the replay needs the agent to understand the bug and needs both versions of the code.
- The agent describes the steps as data and the worker plays them, so the PR contains no replay code. The browser can reach only the app.
- Clips are stored in Postgres: they're small (tens of KB in the test), and this needs no new AWS permissions. Move them to S3 if the database grows.
- Headless Chromium grows the worker image from about 325 MB to 580 MB compressed; AgentCore allows at least 2 GB.
- Not tried yet: a real Claude Code run writing its own replay.

### Apps on Lambda, with the projects host as the option (D43) (2026-12-29)
- Decided with the owner: published apps scale to zero by default, and always-on EC2 is the opt-in, because most apps go unused for days. form-filler moves first, then gets its saves in S3.
- `runtime: lambda | ec2` in the `deploy:` spec. A spec without it means `ec2` and isn't rewritten, so no published app changes or needs a new approval. The proposal agent picks `lambda` for new apps unless the app needs the host.
- Built on Lambda Web Functions, not ordinary functions with a web adapter: the app stays an ordinary Node.js server. Python apps (transcriptor) would need the adapter; not built.
- The build job makes the package from the app's own image, so a repo needs only a Dockerfile for both runtimes.
- A release first goes to a second endpoint (`next`) for a health check, because Lambda calls a revision active even when its app crashes at start.
- Poof's API creates revisions and moves traffic itself. Doing it through CloudFormation would need no new rights for the API, but would make each release and rollback take minutes.
- **New permissions, the part to review:** the CloudFormation role for project stacks can now create IAM roles. It's limited to `poof-proj-*` names, to Lambda, and to roles that carry a permissions boundary: read project secrets and write their logs, nothing else. Poof's API can pass those roles to Lambda and release to project functions.
- The visitor's address: Lambda needs its own name in `Host`, which would break apps that build links or redirects from it. A CloudFront function shared by all apps passes the real one on, and the startup shim puts it back.
- Tested without AWS: form-filler's real image, packed (72 MB, 27 MB zipped) and run in AWS's Lambda Node.js 24 image with a read-only code folder, as a non-root user. It listened after about 0.2 s, and login, health and the signed-out checks behaved as in the container.
- To verify on the first real release: CloudFormation creating a function right after its role, the exact permissions the new resource types need, and the start time on Lambda.
- Not yet: the S3 bucket block, Lambda logs on the errors dashboard, clearing an app's old containers from the host after it moved, and pruning old packages.

### Self-healing, part 3: QA before one review (D44) (2026-12-29)
- Built: a proven fix is released to QA from its PR, without merging. One approval then merges it and releases the same build to prod. Rejecting closes the PR and puts the previous version back on QA.
- It's a new kind of Publish run (`fix`), so it survives API restarts like every release. No Temporal.
- Two approvals stay when unreviewed code could reach something that matters: a key shared with prod, a protected file, an unproven commit. They also stay while the default branch has changes that aren't on prod, because one approval would ship those too. The incident page gives the reason, and the fix goes ahead by itself once that is gone.
- Changed from the design: when the default branch moves during the review, the approval no longer triggers a rebuild on the spot. The other change is released first, then the fix is built and tested again on top of it.
- Found while building: separate QA values (D41) weren't enough on Lambda. An app there runs with its role's credentials, and QA's role could read the shared keys. Now QA's role loses that access once QA has a value for every key, with the usual diff and approval at the next release.
- Prod gets only what ran on QA: the content of the merged commit is compared with the build, and prod isn't touched if they differ.
- A fix cut off by an API restart starts again by itself, at most once in a row. Before, every deploy of Poof failed the fixes in progress.
- Tested with fake GitHub and AWS. Not tried yet: a real fix going through QA, and removing QA's access on a real Lambda app.

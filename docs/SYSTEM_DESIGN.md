# Poof — System Design (draft v0.6, ready for phase 0)

> Status: **design agreed for the POC.** v0.6 adds review #5 (D19–D21). There are no blocking open questions. v0.5 added review #4: the chat orchestrator moves to LangGraph (§5), and form-filler is the pilot project (§11). v0.4 added review #3: one AWS account, docker compose support, and the tech stack chosen from your recent repos (§9.1). v0.3 added review #2. The main change: **Poof and all projects run on localhost (ports) for now**, while the agents run on AWS AgentCore. Open questions are in §10.

## 1. What Poof is

Poof is a **personal gateway and software factory for private AI projects**.

| # | Requirement | Short name |
|---|-------------|------------|
| R1 | Home page lists all registered projects. Selecting one opens that project's UI (its own port for now, its own subdomain later). | **Gateway** |
| R2 | A chat in which the harness uses the projects as tools, through MCP wrappers. | **Chat** |
| R3 | A shared software factory. It drives the owner's coding model (first: Claude Code on a Claude subscription) through plan → code → test → PR → approval → QA → prod. | **Factory** |
| R4 | Every project gets a fixed floating circle that opens **"poof"**, a small factory window scoped to the current project and page. | **Poof widget** |
| R5 | Agents run on **AWS Bedrock AgentCore** from day 1. | **Platform** |
| R6 | Works well on mobile. In the localhost phase this means a responsive layout only (see §8.3). | **Mobile** |

### 1.1 Decisions log

| # | Decision | Consequence |
|---|---|---|
| D1 | Single user (owner) for the POC | Owner-only login. Subscription auth stays within individual-use terms. |
| D2 | ~~Render + subdomains~~ → **localhost + ports for now**. Render and subdomains come later. | Everything user-facing runs locally. `DeployTarget` = local process supervisor (§4.3). Render becomes a second `DeployTarget` later. |
| D3 | GitHub first, behind a `GitProvider` abstraction (GitLab later) | PR/MR, checks and tokens all go through one interface. |
| D4 | A project opens on its own origin (port), not in an iframe | The shell links out. The widget brings Poof into the project. |
| D5 | QA environment, with tests run there before prod | QA and prod are separate local instances per project, with a QA verify phase and a prod gate. |
| D6 | AWS AgentCore Gateway for MCP | **Blocked on localhost**: AWS can't reach `localhost` MCP servers. See §5 for the interim. |
| D7 | AWS from the start | The factory worker runs on AgentCore Runtime. Poof talks to it outbound only. |
| D8 | Run state machine in Poof API + Postgres (no Step Functions) | Accepted. |
| D9 | **Login with GitHub** | One **GitHub App** handles both owner login (user OAuth, allowlisted to your GitHub user id) and per-repo installation tokens for the factory. |
| D10 | **Existing projects have no tests** | Every project gets a **bootstrap run** that adds e2e smoke tests, test commands, `poof.yaml` and the widget tag (§4.4). Until those are merged, QA falls back to an automatic smoke check. |
| D11 | Work on **existing projects only** | No "create project" flow. Registration = pick an existing GitHub repo. |
| D12 | Prod promotion **always needs manual approval** in the POC | `prod_gate: always`, not configurable yet. |
| D13 | **One AWS account** for now. Split into dev and prod at the hosted phase (§8.4). | CDK stacks are parametrized by stage from day 1. |
| D14 | **Some projects need docker compose** (databases, Redis, etc.) | LocalTarget supports `process`, `compose` and hybrid runtimes, with port and volume isolation between QA and prod (§4.3). |
| D15 | **Stack follows your recent repos** | Next.js + Tailwind + shadcn/Radix for the shell, NestJS + Prisma for the API, npm workspaces (§9.1). |
| D16 | Chat on localhost uses the **local tool bridge** | Tool calls come back to the local API, which runs them. |
| D17 | **Chat orchestrator = LangGraph (Python)** on AgentCore Runtime | The factory stays on the Claude Agent SDK. The chat model is **Claude via Bedrock**, not the subscription (§5.3). |
| D18 | **Pilot project: form-filler** | Phases 1–3 are validated end to end on it (§11). |
| D19 | **Chat model = Claude on Bedrock** (`ChatBedrockConverse`) | Uses the runtime's IAM role. Bedrock model access must be enabled in the region. |
| D20 | **Project secrets: QA and prod share keys for now** (for published apps, D41 adds optional QA values) (e.g. one `ANTHROPIC_API_KEY`) | The `~/.poof/secrets/<project>/<env>.env` layout already supports separate keys later with no design change. |
| D21 | **form-filler ports:** prod `:3010`, QA `:3011`, `:3000` left for dev | — |
| D24 | **Phase 1 worker transport = SSE over `/invocations`**, not WebSocket | One-way event stream is enough while there are no mid-run human prompts. The agent runs with a fixed tool allowlist (`dontAsk`), not interactive `canUseTool` approvals. WebSocket comes with plan/permission gates. |
| D25 | **Claude token in AWS Secrets Manager** (`poof/<stage>/claude-oauth-token`), not the AgentCore Identity vault | Simpler for one owner: Poof writes it (PutSecretValue), only the runtime role reads it. Revisit if Poof gets other users. |
| D26 | **Factory runtime in PUBLIC network mode** for dev, with IAM (SigV4) inbound auth | The worker needs outbound GitHub, Anthropic and npm access. A VPC with NAT costs money and isn't needed for one owner. |
| D27 | **Code gate always on; merge = squash** via the API, branch deleted | The PR is the review surface. Approving in Poof squash-merges; rejecting closes the PR. Merges/closes done on GitHub are picked up by polling (30 s). |
| D28 | **Coding agents are pluggable** (`CodingAgent` in the worker, an agent-kind registry in the API). Claude Code is the only implementation for now | Adding an agent = one worker module + one registry entry; runs, connections and policy don't change. |
| D29 | **Agent connections** replace the single Claude token: one Secrets Manager secret per connection (`poof/<stage>/agents/<id>`), metadata in Postgres, one default | The API creates/replaces/deletes secrets with the owner's credentials; the runtime role can only read `poof/<stage>/agents/*` (and the legacy token). Each invocation names its secret id; the value never travels. Test = one tool-less agent turn on the worker (`check` phase). |
| D30 | **Per-project agent policy in Poof's DB** (connection, max cost per run, max turns, extra blocked tools), not in `poof.yaml` | The agent can't raise its own limits through a PR. Pushing, remotes and web access stay blocked regardless. |
| D31 | **Guided sign-in deferred.** There is no official third-party OAuth for Claude subscriptions; it would mean scripting the CLI's interactive `setup-token` flow | Pasting a long-lived token stays the method until it's a real pain. |
| D32 | ~~**Poof itself is hosted on Render**~~ (superseded by D34) (supersedes the "localhost for now" part of D2 for the shell and API): two web services + Render Postgres; the shell proxies `/api/*` to the API's private address; AWS access via the least-privilege IAM user `poof-render-<stage>` (owner-created access key, stored only in Render). Setup in `docs/RENDER.md` | The session cookie stays first-party (onrender.com is a public suffix). Projects and their QA/prod environments still run on the owner's machine until a hosted DeployTarget exists, so project up/down status shows "down" when hosted. |
| D33 | **Security hardening before hosting**: owner matched by GitHub numeric user id (not login); setup routes off when hosted and never replace an existing app; repo commands run without credential env vars or tokens (partial: AgentCore serves role credentials from a metadata endpoint, which repo code can still reach); baseline security headers + CSP on shell and API | Accepted risk, revisit later: the agent can read its own Claude token via Bash, repo/dependency code can reach the role's credentials via the metadata endpoint, and the worker has open egress (fix = VPC + egress allowlist proxy, metadata blocking, narrower role). |
| D34 | **Poof is hosted on one EC2 instance in the project account** (supersedes D32): a t4g.small (Amazon Linux 2023, pinned AMI) runs Caddy, shell, API and Postgres 17 in Docker; CloudFront in front gives HTTPS on `*.cloudfront.net` (no domain). The instance accepts HTTP only from CloudFront's managed prefix list **and** only with a secret origin header (Caddy returns 403 otherwise); no SSH (Session Manager only); IMDSv2 with hop limit 2. AWS access via the instance role (same least-privilege statements as the old Render user), so **no access key exists**. Config from SSM Parameter Store + Secrets Manager at boot; releases = immutable ECR tags pushed by `scripts/deploy-host.sh`, rolled out via SSM Run Command. Daily `pg_dump` to a private S3 bucket (30-day expiry), automatic security updates via dnf-automatic. Setup in `docs/HOSTING.md` | Chosen over Render (~$20/mo, long-lived AWS key), Lightsail (~$29, no instance roles for containers), ECS Fargate + ALB + RDS (~$45–50) and Amplify + Lambda (orchestrator doesn't fit Lambda). ≈$18/mo, paid from the free plan's credits first. Trade-off: the owner operates the server (single instance, single AZ, no automatic failover; a lost instance is restored from the latest daily backup). |
| D35 | **CI/CD with GitHub Actions** (`.github/workflows/ci-cd.yml`): every PR and push runs typecheck, lint, unit tests and API e2e tests (Postgres service); PRs also build the three ARM images. Pushes to **`main`** (the default branch; work lands through PRs) deploy automatically, no approval step: factory image when `agents/factory` or `packages/events` changed, then `scripts/deploy-host.sh` (`cdk deploy` + new release + health check through CloudFront). AWS access via GitHub OIDC → role `poof-github-deploy-<stage>`, trusted only for `repo:<owner>/poof:ref:refs/heads/main`; the role ARN is a repo secret. Values the deploy must not lose (pinned host AMI, current factory image tag) live in SSM under `/poof/<stage>/deploy/` | The role can run `cdk deploy`, i.e. change anything in the stack, so branch protection on `main` (PR + passing CI) is part of the boundary. PRs, including from forks, run on `refs/pull/*` and can't assume the role. |
| D36 | **Alarms and self-healing for the hosted Poof**: SNS topic `poof-alerts-<stage>` (owner's email subscribed out of band with `scripts/subscribe-alerts.sh`, never in the repo) gets every alarm and its recovery. The host reboots on instance status-check failure and is recovered onto healthy hardware on system status-check failure. A Lambda in the project Region checks `https://<CloudFront>/api/health` every 5 minutes (alarm after 2 failures or missing data). The factory runtime alarms on SystemErrors, Errors and Throttles. The runtime's log groups keep 30 days. On the host, Docker health checks (API, shell, Postgres) plus `poof-heal.timer` restart unhealthy containers. The host has termination protection, and its root disk survives termination (set by `deploy-host.sh` via the EC2 API, because changing it in CloudFormation shows as a possible instance replacement). **Data protection (2026-12-25):** Data Lifecycle Manager snapshots every host tagged `poof:snapshots=hourly` (Poof's and the projects host) each hour and keeps 48, with alarms on a failed snapshot or none in 3 hours. Daily `pg_dump`s in S3 remain the second copy. `scripts/restore-drill.sh` proves both restore (HOSTING.md → Restore) | No us-east-1 resources: CloudFront's own metrics live only there, so the site check runs from the project Region instead. ≈$1/month (8 alarms, Lambda within the free tier). Still a single instance: an AZ outage means downtime until it recovers. |
| D37 | **Publish: hosted deploys for registered projects, "the agent proposes, code applies"** (§4.6). A dedicated Publish page shows every stage live, from analysis to the deployed address, with the approval in the same place. The factory analyzes the repo and proposes, in a PR, a Dockerfile, a health endpoint and a declarative `deploy:` spec in `poof.yaml`. Poof shows the owner the spec, the `cdk diff` and a cost estimate. After approval, Poof's control plane builds (CodeBuild, ARM) and applies a per-project CDK stack made **only of vetted building blocks** (v1: web service, Postgres, secrets) through a restricted CloudFormation execution role, then releases to a shared **projects host** (separate from Poof's) and verifies through the project's own CloudFront address. Each project gets **two environments on that host, QA and prod**, as separate containers with separate databases: a merge goes to QA, the e2e suite runs there, and the owner promotes to prod. The agent never gets AWS write access; read-only AWS MCP tools come in v2, a deploy-failure diagnosis agent in v3. Human-in-the-loop waits stay in Poof's Postgres-backed orchestrator (no LangGraph); Lambda Durable Functions is the upgrade path once Poof runs more than one API instance | Apps differ, so an agent should reason about them, but agent-made AWS changes would bypass review, diffs and cost control, and expose AWS to prompt injection from repo content. No domain yet (owner's choice): one CloudFront distribution per project; subdomains later without redesign. ≈$20/month for the projects host plus a few dollars per project. |
| D38 | **Production logs in CloudWatch, 30 days** (§8.5): Docker on both hosts ships container logs to `/poof/<stage>/host` and `/poof-projects/<stage>/apps`. The hosted API logs JSON; every 5xx, failed run and failed publish stage has an `errorType` and a `fingerprint` to group by. The dashboard `poof-<stage>-errors` ranks them, and the alarm `poof-<stage>-api-errors` mails the owner | Before this, a deploy deleted the logs of the release it replaced. Chosen over self-hosted SigNoz (needs a 4 GB server of its own, about $31/month, plus ClickHouse and Postgres to operate) and SigNoz Cloud (from $49/month): current volume fits CloudWatch's free allowance. No request tracing or browser errors yet. |
| D39 | **Publish checks that an app logs its critical and high failures** (§4.6): the proposal agent reviews the server code, adds missing logging in the proposal PR and reports each failure point as logged, added or missing. The Log check stage reads the report and shows it on Approval; gaps are a warning, not a block | Poof can only collect what an app prints (D38), so an error that is caught and dropped is invisible in production. Owner's choice: warn, because the report is an agent's judgement and a false alarm shouldn't stop a release. First publish only; later merges run no agent. |
| D40 | **Self-healing for published projects, with one review at the end** (§4.7, parts 1 and 2 built: detection, the Fixes page, "Fix this" and the test proof): an `incidents` module in Poof's API, not a separate service, groups production errors into incidents and starts a fix run for each. The fix is proven by a test, released to QA from its PR branch, and waits for one owner approval that merges it and promotes the same image. A Fixes page shows every incident and attempt | For incident runs only, one approval replaces the code gate (D27) and the prod gate (D12); prod still always needs the owner. Starting fixes without a click waits for restricted worker egress (closes part of D33) and separate QA secrets (changes D20). Poof itself is out of scope: D36 covers it. |
| D41 | **Optional QA-only secret values for published projects** (extends D20): every secret name has a second Secrets Manager secret for QA; until the owner sets it, QA uses the shared value | Self-healing (D40) will run fixes on QA before the review, and unreviewed code must not hold prod keys. A fix may skip the pre-QA review only when all of the app's QA values are set. |
| D42 | **Clips of errors are replays, not visitor sessions** (§4.7): during a fix run the worker replays the error in headless Chromium on the old code and on the fix, and records both; a screenshot if recording fails, or the reason if there is nothing to show | Poof learns of an error from logs, after the fact. Recording visitors would need masking, consent and a script in every app. A replay has no visitor data and also shows the fix working. |
| D43 | **Published apps run on AWS Lambda by default, and on the projects host when they need it** (§4.6, extends D37): `runtime: lambda \| ec2` in the `deploy:` spec. Lambda Web Functions run the app's ordinary Node.js server and scale to zero. The same Dockerfile and build job make the package. Each environment has its own function and its own role within a permissions boundary. Specs without `runtime` stay on `ec2`, and an app moves one address at a time | The owner doesn't use every app every day, and some days uses none, but the host costs the same either way. Web Functions rather than ordinary Lambda functions: no rewrite, many requests per copy, and no payload limit on form-filler's PDF uploads that API Gateway or a function URL would add. They are Node.js only, so apps in other languages, with Postgres or with files to keep stay on the host. The host's cost ends only when the last app leaves it |
| D44 | **A fix goes to QA from its PR, and one approval merges it and ships the same build** (§4.7, part 3 of D40): only when the unreviewed code can't reach a key prod uses and the PR touches no protected file. Otherwise the fix keeps two approvals, and the page says why. For apps on Lambda, QA's role loses access to the shared keys once QA has a value for each | Prod gets exactly what was tried on QA: the build comes from GitHub's test merge, and it is promoted only if the merged commit has the same content. An approval ships only the fix, so a default branch with other unreleased changes means two approvals. On Lambda an app runs with its role's credentials, so D41's separate values weren't enough there. |
| D22 | **AWS region `eu-north-1`**, profile `poof` (new AWS experience project, FREE plan, $100 credits; Bedrock, AgentCore, ECR, S3, CodeBuild, CloudFormation, Secrets Manager, KMS and CloudWatch are all on the free-plan list) | All AWS resources go there. Other regions are blocked by an organization policy. Bedrock Claude via `eu.*` inference profiles. |

## 2. Prior art: what we borrow

| Project | What we take |
|---|---|
| **OpenHands** (MIT) | Event-stream model of a run, and a sandboxed runtime. |
| **Open SWE** (LangChain) | The PR as approval surface, a safety-net PR, and iterating by commenting. |
| **vibe-kanban** | Task → Attempt model and in-UI diff review. Also its **local process + worktree** management, which is relevant now that we run on localhost. |
| **claudecodeui**, **Happy / HAPI** | Mobile-first session UX and push approvals (once hosted). claudecodeui is AGPL, so we take ideas only, no code. |
| **stagewise**, **react-grab** | The widget's element picker and page-context capture. |
| **AWS sample: Claude Code on AgentCore** | Worker image layout and a microVM per session. |
| **Backstage** | Per-project manifest (`poof.yaml`). |

## 3. Architecture (localhost phase)

```mermaid
flowchart TB
  subgraph Laptop["Owner's machine (localhost)"]
    Browser["Browser"]
    Shell["Poof Shell :4000"]
    API["Poof API :4001<br/>REST + WS · run orchestrator<br/>deploy supervisor · GitHub poller"]
    PG[("Postgres :5432 (docker)")]
    subgraph Proj["Project instances (supervised by Poof)"]
      Aprod["A-prod :3010"] --- Aqa["A-qa :3011"]
      Bprod["B-prod :3020"] --- Bqa["B-qa :3021"]
    end
    QA["QA runner<br/>(Playwright, local)"]
  end

  subgraph AWS["AWS"]
    Fac["AgentCore Runtime: Factory Worker<br/>Claude Code + Agent SDK + git<br/>microVM per phase"]
    Id["AgentCore Identity (vault)"]
    Mem["AgentCore Memory"]
    Obs["AgentCore Observability"]
    S3[("S3: artifacts, transcripts")]
  end

  GH["GitHub"]
  Anth["Anthropic"]

  Browser --> Shell & Aprod & Aqa
  Browser -->|widget iframe| Shell
  Shell --> API --> PG
  API -->|"outbound: InvokeAgentRuntime<br/>WebSocket stream (bidirectional)"| Fac
  API -->|poll PRs / checks| GH
  API --> Proj
  API --> QA --> Aqa
  Fac --> Id & Mem & S3
  Fac --> Anth
  Fac --> GH
```

**What localhost changes, and how the design handles it:**

| Problem | Solution |
|---|---|
| AWS can't call back to `localhost` (webhooks, event callbacks) | **Outbound only.** The API opens a **WebSocket stream** to the runtime session (`InvokeAgentRuntimeWithWebSocketStream`) and receives events on it. Permission approvals (`canUseTool`) go back over the same socket. The worker also writes events to S3, so a dropped connection loses no history. |
| GitHub webhooks can't reach `localhost` | The API **polls** GitHub (PR state and checks) every 15–30 s while a run waits. This is implemented as `GitProvider.watch()`, so it can switch to webhooks when hosted. |
| QA and prod "deploys" | A local **process supervisor** in the API: a git worktree per (project, env, commit), then the install/build/start commands with `PORT`, health check, and logs (§4.3). |
| QA tests can't run in AWS against `localhost:3011` | The **QA runner runs locally** (Playwright) against the QA port. The worker in AWS *writes* tests; the laptop *runs* them against QA. Unit tests still run inside the microVM. |
| Chat tools via AgentCore Gateway can't reach local MCP servers | Interim plan in §5. |
| Cookies ignore ports, so all `localhost:*` apps share one cookie jar | Poof uses a uniquely named cookie (`__poof_sid`, HttpOnly, SameSite=Lax). Different ports are still *same-site*, so the widget iframe (`localhost:4000`) gets the cookie inside any project page. Projects' own cookies can collide with each other. Known and accepted for the POC. |

### 3.1 Components

| Component | Runs | Responsibility |
|---|---|---|
| **Poof Shell** | `localhost:4000` (Next.js App Router + Tailwind + shadcn/ui) | Project catalog, runs dashboard, approval inbox, settings. Also serves `w.js` and the widget iframe page. |
| **Poof API** | `localhost:4001` (NestJS + Prisma) | GitHub login, registry, run orchestrator (Postgres + `pg-boss`), AgentCore client, GitHub poller, **deploy supervisor**, QA runner, WebSocket fan-out to browsers. |
| **Postgres** | docker compose | State. |
| **Factory Worker** | AgentCore Runtime (ECR image) | Clone → Claude Code (Agent SDK) → unit verify → push → PR. Writes tests in bootstrap and fix-up runs. |
| **AgentCore Identity** | AWS | Vault for the Claude token. The GitHub App private key stays local in the POC (see §8.2). |
| **AgentCore Memory / Observability**, **S3** | AWS | Phase summaries, traces, transcripts and artifacts. |

Dev ergonomics: `pnpm dev` starts shell + API, and `docker compose up` starts Postgres. AWS resources come from `infra/aws` (CDK) with one deploy command.

## 4. The Software Factory (R3)

### 4.1 Run lifecycle

```mermaid
stateDiagram-v2
  [*] --> Queued
  Queued --> Planning
  Planning --> AwaitPlanApproval: plan.md
  AwaitPlanApproval --> Implementing: approve / edit
  AwaitPlanApproval --> Cancelled: reject
  Implementing --> Verifying: unit / lint / typecheck (in microVM)
  Verifying --> Implementing: fail (≤N loops)
  Verifying --> PROpen: green → push, open PR
  PROpen --> AwaitCodeApproval: GitHub checks green (or none configured)
  AwaitCodeApproval --> Implementing: request changes
  AwaitCodeApproval --> Merging: approve
  Merging --> DeployQA: supervisor starts A-qa @ merged SHA
  DeployQA --> QAVerify: local runner: e2e (or smoke fallback) vs :qa port
  QAVerify --> Implementing: fail → fix-up PR
  QAVerify --> AwaitProdApproval: pass
  AwaitProdApproval --> DeployProd: approve (always manual)
  DeployProd --> ProdSmoke
  ProdSmoke --> Done: healthy
  ProdSmoke --> RolledBack: unhealthy → previous SHA
  Done --> [*]
```

| Gate | Default |
|---|---|
| Plan | on for shell runs, auto (skipped) for widget runs |
| Code (PR) | always |
| Prod promotion | always (D12) |

**Phases are sessions.** Each AI phase (plan, implement, fix-up) is one AgentCore session. At a gate the worker commits WIP and writes a summary to S3 and Memory, then exits. Nothing idles in AWS while you decide.

### 4.2 Factory worker

* Image: Node 22, Claude Code CLI, Claude Agent SDK, git, `gh`, Playwright (to *author* and dry-run tests), common toolchains.
* Input: `workerInvocationSchema` in `packages/events` (`{runId, phase, prompt, repo{fullName, baseBranch, token}, branch, verify?, requireProof?, context?, author}`). Output: `RunEvent`s as SSE on the `/invocations` response (D24); the run ends with one `phase_result`.
* Steps (implement): clone → drop the token from `.git/config` → install → Claude Code (Agent SDK, `dontAsk` + tool allowlist, no push/remote/web) → verify with up to 2 fix loops (resumed session) → commit as the app bot → push `poof/<run>` → open the PR.
* Local dev runs the same image with docker (`WORKER_MODE=local`); `WORKER_MODE=agentcore` invokes the runtime with one runtime session per run.
* Credentials:
  * The run's agent connection (D29): the invocation names a Secrets Manager id, the worker reads it with the runtime role and injects it only into the agent process (for Claude Code: `CLAUDE_CODE_OAUTH_TOKEN`, with `ANTHROPIC_API_KEY` unset). Every run logs an `auth` event (subscription or not, plan), never the email or the credential.
  * Per-project limits (D30) are passed as `maxBudgetUsd`, `maxTurns` and extra `disallowedTools`.
  * A **1-hour GitHub installation token for one repo**, minted by the API and passed in the invocation payload. It is never logged.
* A safety-net PR opens if the agent didn't open one.

### 4.3 Abstractions

```ts
interface GitProvider {               // GitHubProvider (App) now, GitLabProvider later
  repoToken(repo): Promise<ShortLivedToken>;
  openChangeRequest(o): Promise<CR>;
  getChecks(cr): Promise<CheckStatus>;
  merge(cr): Promise<Commit>;
  watch(cr, onChange): Unsubscribe;   // polling now, webhooks when hosted
}

interface DeployTarget {              // LocalTarget now, AwsTarget for Publish (D37, §4.6)
  deploy(project, env, sha): Promise<Deploy>;
  status(deploy): Promise<DeployStatus>;
  rollback(project, env): Promise<Deploy>;
  logs(deploy): AsyncIterable<string>;
}
```

**LocalTarget** (in the spirit of vibe-kanban's local process management):
* Worktrees live under `~/.poof/deploys/<project>/<env>/<sha>`, with the last 3 kept for rollback.
* It runs `install`, then `build`, then `start` with `PORT=<env port>`, and waits until the health URL returns 200.
* Swap is stop-old, start-new. There is a few seconds of downtime, which is fine locally.
* Processes are supervised, logs are captured, and on API restart it re-adopts or restarts the recorded live SHAs.

**Runtimes (D14).** `poof.yaml` declares how a project runs. There are three modes:

```yaml
# 1. process: plain Next.js app (e.g. form-filler)
runtime:
  mode: process
  install: npm ci
  build: npm run build
  start: npm start -- -p $PORT
  health: /

# 2. hybrid: deps in compose, apps as processes (e.g. blindbench: postgres + redis + nest + next)
runtime:
  mode: hybrid
  compose: { file: docker/docker-compose.dev.yml, services: [postgres, redis] }
  apps:
    - { name: backend,  cwd: backend,  start: npm run start, port_env: PORT, internal: true }
    - { name: frontend, cwd: frontend, start: npx next start -p $PORT, public: true }
  migrate: npm run prisma:migrate --workspace=backend   # runs after compose is up, before apps
  health: /

# 3. compose: the whole stack in compose
runtime:
  mode: compose
  file: docker-compose.yml
  public_service: web          # its container port is mapped to the env port
  public_container_port: 3000
  health: /
```

**QA and prod isolation for compose.** Compose files usually hard-code host ports (`5432:5432`) and share volume names, so a QA stack and a prod stack would collide. LocalTarget handles this as follows:
* It runs each env as its own compose project: `docker compose -p poof-<project>-<env> …`. Containers, networks and **volumes** are namespaced, so QA and prod have separate databases.
* It generates a `docker-compose.poof.yml` override per env. The override **removes host port bindings** from dependency services with `ports: !reset []` (Compose ≥ 2.24), so they are reachable only on the internal network. It maps the public service to the env port.
* In hybrid mode the processes need to reach the dependencies, so dependency ports are instead remapped to an allocated per-env range (e.g. prod 15432, qa 25432). The connection env vars (`DATABASE_URL`, `REDIS_URL`) are rewritten from a per-env `.env.poof`.
* Secrets and `.env` files for each env live in `~/.poof/secrets/<project>/<env>.env`, never in the repo. On first registration Poof seeds them from `.env.example`, and you fill in the values in Settings.
* Rollback works the same way: bring up the previous SHA's compose project. Volumes persist across SHAs within an env, so a DB migration that breaks rollback is a known limitation for the POC.

### 4.4 Bootstrap run (D10: projects have no tests)

When a project is registered, Poof offers a **bootstrap run**. It is a normal factory run with a fixed prompt, so it has the same gates. It:
1. Detects the stack and adds `poof.yaml`: install/build/start commands, health path, ports, and the `verify` and `e2e` commands.
2. Adds a **Playwright smoke suite**: the app boots, key routes render, no console errors, plus one or two critical flows it infers from the code. You review this in the PR.
3. Adds unit-test scaffolding if it's missing.
4. Adds the poof widget `<script>` tag.

Publish (§4.6) uses a separate proposal run for the Dockerfile, health endpoint and `deploy:` spec, so making a project deployable doesn't wait on its tests.

**Smoke fallback** (until bootstrap is merged): QA verify does a headless crawl of the health path and the links it finds from `/`. It fails on non-2xx responses, uncaught errors or console errors.

### 4.5 Claude subscription authentication (owner only)

* **POC:** run `claude setup-token` locally and add it in Settings → Connections. It is stored in AWS Secrets Manager (D29) and never shown again. Connections can be tested, replaced, made default and deleted.
* **Later:** a guided login inside Poof, where a worker session runs `setup-token` and Poof relays the URL and code.
* Policy: individual use only (D1). API-key or Bedrock connections are the path if Poof ever has other users.

### 4.6 Publish: hosted deploys for registered projects (D37)

**Goal.** A registered project goes from repo to a public HTTPS address on AWS, then redeploys on every merge, without the owner writing infrastructure code and without an agent changing AWS directly.

**Principle: the agent proposes, code applies.** Apps differ: one is a single web container, another needs Postgres, secrets, a worker or a nightly job. An agent reasons about that difference. But AWS changes made by an agent at runtime would bypass review, `cdk diff` and cost control, and anything in the repo (README, issue text, code comments) could steer it through prompt injection. So:

| Step | Who | What happens |
|---|---|---|
| 1. Analyze | Factory agent (no AWS credentials, unchanged from §4.2) | Reads the repo, decides what the app needs: services, runtime, port, health check, data stores, secret names, env vars. Follows the "Make a repo deployable" section of the `deploy-to-aws` skill. |
| 2. Propose | Factory agent, as a PR | Adds a Dockerfile, a health endpoint and a `deploy:` section in `poof.yaml`. |
| 3. Validate | Poof (`packages/manifest`, zod) | Rejects unknown keys and anything outside the v1 catalog or its limits. |
| 4. Preview | Poof control plane | Synthesizes the project's stack from the spec with Poof's own CDK app (never code from the project repo), runs `cdk diff`, and estimates the monthly cost. |
| 5. Approve | Owner | One screen: the PR, the spec, the `cdk diff`, the cost estimate, and the secrets to fill in. Approving merges the PR and accepts the infrastructure. |
| 6. Apply and release | Poof control plane | Builds the image, applies the stack, releases to QA, runs the e2e suite there, and after the owner promotes, releases the same image to prod. Each step is verified through that environment's CloudFront address. |

**The deploy spec (`poof.yaml`).** Declarative and closed. The agent fills it in; it can't add infrastructure the catalog doesn't have.

```yaml
deploy:
  runtime: lambda                   # or ec2 (D43); without it, ec2
  services:
    - name: web
      dockerfile: Dockerfile        # built for linux/arm64
      port: 3000
      health: /api/health
      public: true                  # exactly one public service in v1
      memory: 512                   # MiB, container limit on the shared host
      env: { NODE_ENV: production }
      secrets: [ANTHROPIC_API_KEY]  # names only; the owner fills the values in Poof
      migrate: npx prisma migrate deploy   # optional; run by Poof before the swap
  postgres: { version: 17 }         # optional
  integrations:                     # optional, v2
    github_app: { login: true, permissions: { contents: read } }
    oauth: [{ provider: google, secrets: [GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET] }]
```

**Environments.** Every published project has `qa` and `prod` on the projects host, as in the local design (§4.3): separate containers, separate Docker networks and separate Postgres containers (a QA database never sees prod data), each with its own CloudFront address. The same image moves from QA to prod; only the env file differs. Secrets are shared between QA and prod for now (D20). Throwaway per-PR environments (for example Lambda MicroVMs) were considered and set aside for now; they stay an option behind the same spec.

**Building-block catalog.** Each spec entry maps to a tested CDK construct in `infra/projects`. New kinds of infrastructure arrive as reviewed PRs to that catalog, never at deploy time.

| Block | v1 | Implementation |
|---|---|---|
| `services[]` (one public web service) | yes | One container per environment on the projects host behind Caddy, one CloudFront distribution per environment, Docker health check, heal timer (as in D36) |
| `runtime: lambda` (D43) | yes | The service as an AWS Lambda Web Function per environment behind the same kind of CloudFront address. Node.js only; no Postgres, migrations or kept files. Details in `docs/PUBLISH.md` §10b |
| `postgres` | yes | One Postgres container per environment on the projects host, each with its own host volume. Daily `pg_dump` of prod to the projects backup bucket |
| `secrets` | yes | One Secrets Manager secret per project and name, values set by the owner in Poof, rendered into the container's env file at release |
| Worker / cron services | v2 | Non-public containers; cron through a systemd timer |
| Object storage | v2 | One S3 bucket per project, access through the host role scoped to that bucket |
| `integrations.github_app` | v2 | A GitHub App for the project itself (login with GitHub, repo access), created through GitHub's app-manifest flow like Poof's own app (`apps/api/src/github/setup.controller.ts`). See *Integrations* below |
| `integrations.oauth` | v2 | Guided setup for providers without a manifest flow (Google, Stripe, …): Poof shows the exact callback URLs and the secret fields to fill |
| Managed Postgres (RDS) | later | When a project needs it; it changes the cost estimate a lot, so the approval screen must show it |

**Repo access (v1).** Publish needs Poof's existing GitHub App installed on the project repo (no new app per project). Before Analyze, Poof checks the installation; if it's missing, the Publish page shows **Install on this repo**, which opens the app's installation page on GitHub, and the run continues once the installation appears.

**Integrations (v2).** Callback URLs only exist after the environments do, which is what broke Poof's own GitHub login after the move to AWS (it was created with localhost URLs). So integrations get their own stage, after Apply and before the first QA release:
* `github_app`: Poof builds the manifest (name, permissions, callback URLs for both QA and prod, webhooks off unless asked for), the Publish page shows **Create GitHub App**, and the owner confirms on GitHub. GitHub requires that confirmation, and it's the right gate. GitHub's callback hands the credentials to Poof, which writes them straight into the project's secrets and env files; they never pass through chat, logs or the repo. If an environment's address changes, Poof shows the URLs to update.
* `oauth`: the page lists each provider's callback URLs for QA and prod, with fields for the secrets the spec names. The stage completes when they're filled.

**Run states.** Publish is a new run kind in the existing orchestrator (§4.1), not a new system.

* First publish: `checking_repo_access → analyzing → proposal_open → awaiting_approval → merging → building → applying → [integrations] → [migrating_qa] → releasing_qa → testing_qa → awaiting_promotion → [backing_up_prod → migrating_prod] → releasing_prod → verifying_prod → live` or `failed`. Bracketed states run only when the spec needs them. `[integrations]` (v2) runs only when the spec has any, and waits for the owner.
* Later merges: `building → [migrating_qa] → releasing_qa → testing_qa → awaiting_promotion → [backing_up_prod → migrating_prod] → releasing_prod → verifying_prod`. `testing_qa` runs the project's `factory.e2e` command against the QA address (the smoke crawl until bootstrap adds tests, §4.4). Promotion is an owner approval; auto-promote on green QA can be a per-project setting later (D30). A merge that changes the `deploy:` spec goes back through `previewing → awaiting_approval` before `applying`.
* Rollback re-releases the previous image tag to prod. QA can be reset to prod's release. A database migration that breaks rollback remains a known limitation, as with LocalTarget.
* `AwsTarget` implements the `DeployTarget` interface (§4.3) for all of this.
* **As built in v1 (`apps/api/src/publish`).** The stage graph is data (`graph.ts`): the engine follows it and the Publish page draws from it. Each stage is a `run_stages` row with the ids of its AWS work (CodeBuild build, SSM command), so a restarted API resumes running stages instead of failing them. Differences from the list above:
  * **Apply comes before Build**, because the project stack creates the image repository.
  * **Secrets** is its own gate between Build and Release QA: it waits until the owner has set every secret the spec names. Values go straight to Secrets Manager, write-only.
  * Migrations and the pre-migration prod backup run inside the release step on the projects host (`release.sh`), and their output shows in that stage, rather than as separate stages.
  * **Test QA** checks the health path and the home page through CloudFront until `factory.e2e` exists.
  * A release run starts with **Spec check**: an unchanged `deploy:` spec skips Preview, Approval and Apply.
  * Rollback is a two-stage run (release and check) for one environment.
  * `AwsTarget`'s role is played by `ProjectsCloud` (`cloud.ts`), the one place that calls AWS.

**Unpublish (2026-12-29).** A fourth run kind takes the whole app down: delete the project stack, take a final database backup (kept 30 days), remove the project from the projects host, then reset the project to not published. The owner confirms by typing the project name. Details in `docs/PUBLISH.md` §11b.

Engineering deep dives (engine, proposal, spec, apply, build, release, secrets, security, failure handling): `docs/PUBLISH.md`.

**Publish UI.** A dedicated page per project, `/projects/<name>/publish`, shows the whole path from repo to live address. It reads the same run events the factory already streams over SSE (`packages/events`), so it updates live.

* **Pipeline view:** the stages in order (Repo access, Analyze, Proposal PR, Approval, Build, Apply, Integrations, Migrate QA, Release QA, Test QA, Promote, Back up and migrate prod, Release prod, Verify, Live), each with its state (waiting, running, passed, failed, skipped), start time and duration. A failed stage shows its error and a link to the full log. Test QA shows the e2e results per test, with screenshots and traces for failures.
* **Stage details:** expanding a stage shows its log stream (agent transcript for Analyze, CodeBuild log for Build, CloudFormation events for Apply, release and health-check output for Release and Verify).
* **Promote panel:** at the Promote stage, the QA address to try, the QA test results and the commits since prod, with **Promote to prod**.
* **Approval panel:** at the approval stage, the PR link, the proposed spec, the `cdk diff`, the cost estimate and the secrets to fill, with **Approve** and **Reject**. Approving here is the same approval as anywhere else in Poof.
* **Live status:** the QA and prod addresses, the release each one runs (commit and time), the site check's latest result, and the project's alarms.
* **History:** past publish and release runs with their outcome, and **Roll back** to any earlier successful release.
* The home page tile shows a small status badge (live, deploying, failed, not published) that opens this page.
* **As built in v1 (`apps/shell/src/app/projects/[slug]/publish`):** the page reads `GET /projects/:slug/publish` and refreshes on the active run's `status` events (plus a 10-second poll). Stage details show the stage's stored output (CodeBuild log tail, cdk output, release output) rather than a live log stream. Not yet built: per-test e2e results, commits since prod on the promote panel, and the project's alarms in live status. The tile badge shows not published, deploying or live.

**Human-in-the-loop waits.** The orchestrator keeps run state in Postgres, and the owner's approval resumes the run, exactly like PR approval today. No LangGraph, which stays in the chat (§5). The upgrade path, once Poof runs more than one API instance, is Lambda Durable Functions: a durable execution waits for a callback (up to a year, with no compute cost while waiting), and Poof's approval endpoint sends that callback. Step Functions (`.waitForTaskToken`) is the alternative if the flow becomes mostly AWS service calls.

**AWS services.**

| Need | Service | Notes |
|---|---|---|
| Agent runs (analyze, later diagnose) | AgentCore Runtime (existing) | New prompts in the same worker |
| Image builds | CodeBuild, ARM | Runs untrusted repo code (Dockerfile `RUN`), so its role can only push to that project's ECR repository. No secrets, no other AWS access |
| Applying stacks | CloudFormation through CDK, one stack per project, run by the `poof-projects-apply` CodeBuild project | Uses a dedicated CloudFormation execution role with a permissions boundary that allows only the catalog's resource types, tagged or named for that project. Not the bootstrap's default admin execution role |
| Running apps | EC2 projects host (t4g.small) | Separate from Poof's host. Its role can pull only the project ECR repositories, read only the projects' parameters and secrets, and write only to the projects backup bucket. No access to Poof's secrets |
| Public address | CloudFront per project | No domain yet. Each distribution sends a project header and a shared origin secret; Caddy routes by the header and refuses requests without the secret. Subdomains can replace this later |
| Monitoring | CloudWatch, the D36 site-check Lambda (one check per project URL), the existing alerts topic | |
| Per-project cost | The `poof:project` tag on every resource, for Cost Explorer | A per-project budget was planned, but the CloudFormation `AWS::Budgets::Budget` type isn't available in eu-north-1, and the project can't create resources in us-east-1. Revisit (for example, Budgets API calls from Poof) once confirmed allowed |
| Cost estimate | Public AWS price-list files | The Pricing API endpoints are outside the project Region |

**Isolation.** Projects share one host and are separated by containers, one Docker network per project and per-project env files. That's acceptable for the owner's own projects (D1). A project that needs stronger isolation gets its own host, a later option behind the same spec.

**Cost.** About $20 a month for the projects host (instance, disk, public IPv4). With two environments per project, a t4g.small (2 GiB) fits roughly two or three small projects; the next size up (t4g.medium) adds about $12 a month. Per project: $0.40 a month per secret, cents for ECR, S3 backups and CloudFront at pilot traffic, and a few build minutes per deploy. Figures to confirm against current prices when it's built.

**Phases.**

| Phase | Scope |
|---|---|
| v1 | Publish UI (pipeline, approval panel, live status, history), repo-installation check, spec and validation, the three v1 blocks, projects host, CodeBuild, per-project stack and CloudFront, approval screen with `cdk diff` (cost estimate may follow), deploy on merge, rollback. Pilot: form-filler |
| v2 | Read-only AWS MCP tools for the agent (docs, pricing, Region availability, and describe and log reads scoped to the project's tags); cost estimate on the approval screen; worker, cron and bucket blocks; integrations (GitHub App through the manifest flow, guided OAuth setup) |
| v3 | Deploy-failure diagnosis: an agent with the read-only tools and the skill's troubleshooting table opens a fix PR. Agent-proposed catalog blocks, as reviewed PRs to `infra/projects` |

**Pilot: form-filler.** One Next.js service, no database, one secret (`ANTHROPIC_API_KEY`). The proposal PR adds a Dockerfile, a health route, `next start` on the container port, and the `deploy:` section. Done when QA and prod are live at their own CloudFront addresses, a merge reaches QA and passes its tests, promotion updates prod, a rollback works, and its site check reports to the alerts topic.

**Decided (owner, 2026-12-25).**
1. **Stacks are applied by a CodeBuild project, not by Poof's server.** A second CodeBuild project (`poof-projects-apply`) checks out Poof's repo at the deployed commit and runs `cdk diff` (for the approval screen) and `cdk deploy` for one project's stack. Only its role may pass the restricted CloudFormation execution role; Poof's instance role can only start that build and read its logs and status. Reasons: the power to create infrastructure stays off the server that holds the Claude token and GitHub credentials, a crashed or slow deploy can't affect Poof, and CDK doesn't compete for memory on the 2 GiB host. Cost: 30 to 60 seconds of start-up per run and a few build minutes.
2. **Migrations are their own stage, run by Poof before the swap.** The spec names the command (`migrate:` on the service, e.g. `npx prisma migrate deploy`). Poof runs it in a one-off container from the new image, on that environment's network and env file, before replacing the running container, so a failure leaves the old version serving. Before every prod migration Poof takes a `pg_dump` to the projects backup bucket, kept 30 days, so a bad migration can be undone. No `migrate:` means no stage. The agent shouldn't also migrate in the image's start command.

### 4.7 Self-healing: from a production error to a reviewed fix (D40)

**Status: parts 1 to 3 of 5 are built** (see the order of work below): detection, incidents, the Fixes page with "Fix this", the test proof, and QA before a single review. Until part 4 exists, the owner marks an error as resolved. Covers published projects. Poof's own failures stay with the alarms and reboots in D36, because a broken API can't fix itself.

The flow lives in an `incidents` module in Poof's API. It needs the same database, GitHub access, agent connections and run state as the factory, and the heavy work already runs in the worker.

| Step | What happens |
|---|---|
| 1. Detect | Every minute the API reads new error lines from the projects' log group (D38), container restarts and failed health checks. It groups them by project, environment and fingerprint into an incident |
| 2. Fix | The incident starts a run with `origin: incident`. The stack trace, log excerpt and live commit go in the run's context, not its prompt, because the prompt is copied into the PR |
| 3. Prove | The agent adds a test for the bug. The worker checks that it fails on the old code and passes on the fix. A run whose checks fail stops and notifies the owner; it doesn't reach QA |
| 4. QA | Poof builds the PR branch and releases it to QA without merging, then runs the QA checks and the project's e2e tests where they exist |
| 5. Review | The only gate: root cause, diff, test results before and after, and the QA link |
| 6. Ship | Approve merges the PR and promotes the image that ran in QA. Reject closes the PR and restores the previous QA release. If the default branch moved, the approval doesn't count: the fix is built and tested again once that change is on prod |
| 7. Watch | The incident is resolved after a quiet period in prod. If the health check fails or the error returns, Poof rolls prod back and reopens it |

**Detection, as built** (`apps/api/src/incidents`):
* It reads the prod `app` and `health` log streams of projects with a live prod release, one minute behind, and stores how far it got. QA errors don't open incidents.
* Docker sends each line of a stack trace as its own event, so all lines are read and traces are put back together before grouping by error type and fingerprint.
* `heal.sh` on the projects host writes to the `health` stream when an app's process exits or fails 3 health checks.
* Known credential formats and email addresses are removed before anything is stored or sent to the agent. At most 200 open incidents per project.
* An app's logs reach CloudWatch from its first prod release after D38. Older prod containers log only on the host, so they report health events but no errors until then.

**Proof, as built** (`agents/factory/src/prove.ts`, for invocations with `requireProof`):
* The agent ends its summary with a "Regression test" section: the command and the test files. A project with no test setup gets a standalone test for the runtime's built-in runner, not a new framework (D10).
* The worker runs that command on the fix (must pass), on the old code with only the test and package files kept (must fail), and on the fix again (must pass, so a flaky test isn't proof).
* On the old code, a missing import, file or command doesn't count as failing: that says nothing about the bug.
* The project's checks must pass too. After 2 rounds of corrections without proof the run fails, and nothing is pushed.
* The owner sees both test outputs on the run and on the incident. The worker can't tell whether the test fails for the right reason in every case, so that stays part of the review.
* A fix made only in package files (a dependency update) can't be proven this way, so it ends as a failed attempt.

**Clips, as built (D42)** (`agents/factory/src/replay.ts`, `recorder.ts`), after the proof:
* The agent describes the replay in `.poof-replay.json`: a start command, a page to open and up to 12 fixed kinds of steps, no scripts. Git ignores the file in the workspace, so it never reaches the PR.
* The worker starts the old code, plays the steps and records them, then does the same with the fix. A strip on the page names the failure (`GET /api/total → 500`), because many errors leave no trace on screen.
* A clip is shown only when the old code fails in a way the fix doesn't: a 5xx or missing response, an uncaught page error, or a text the agent named.
* The browser can only reach the app itself. The app runs without credentials, databases or outside services, so apps that can't start that way have no clip.
* No clip never fails a run; the page gives the reason. Clips (at most 3 MB each) are in Postgres (`run_clips`), are only served to the signed-in owner, and aren't added to the PR.

**QA and the single review, as built (D44)** (run kind `fix` in `apps/api/src/publish`, rules in `fix-policy.ts`):
* Every minute Poof checks each fix PR that waits for the owner. It takes the PR to QA when all of these hold; otherwise the incident page shows what is missing, and the owner can use the two approvals (merge, then promote):
  * the fix is proven, and the PR has no commits after the tested one;
  * every secret of the app has a QA value (D41), and on Lambda a stack without QA's access to the shared keys has been applied;
  * no protected file is touched;
  * the default branch is what runs on prod, no other release is in progress, and there is no conflict.
* The stages are Build, Release QA, Test QA, Review, Merge, Release prod, Verify prod. They are rows like those of every Publish run, so an API restart doesn't interrupt them.
* It builds GitHub's test merge of the PR. After the approval it checks again that neither side moved, merges only the tested commit, and compares the content of the merged commit with the build. If they differ, prod isn't touched and an ordinary release run takes over.
* Rejecting closes the PR and releases the previous version to QA again. So does a commit pushed to the PR, or a default branch that moved.
* Merging the PR on GitHub approves the code, not prod: an ordinary release run asks for the promotion.
* Test QA is the check every release gets: the health path and the home page answer. A project's e2e tests don't run against QA yet.
* An API restart still cuts off the agent part of a fix. That attempt fails and a new one starts by itself, unless two in a row were cut off.
* On Lambda, QA's access to the shared keys ends with the app's next release after the owner has set the last QA value. That release shows the diff and asks for approval once.

**Limits.** One active fix per project, two attempts per incident, a daily budget and an off switch per project. Outages and missing secrets notify the owner instead of starting a fix. An incident outlives its runs, so a run interrupted by an API restart can be retried.

**Protected files.** A fix that touches `poof.yaml`, the Dockerfile, database migrations or CI workflows, or removes lines from an existing test, waits for the owner before QA. Adding to a test file is fine. Rolling back an app doesn't undo a migration.

**Before fixes start without a click.** App visitors can write text that ends up in logs, so it can reach the agent:
* the worker's egress is restricted to the services it needs, and log content is marked as untrusted data;
* QA gets its own secrets, because unreviewed code runs there (built, D41; the owner sets the values per app).

Until both are in place, the owner starts each fix with a "Fix this" button.

**Fixes page** (`/fixes`, linked from the header, with a filter per project):
* **List:** each incident's project, error, status, how often and when it was seen, attempts and cost. Incidents waiting for review come first.
* **Incident page:** a timeline from the first error to the result, including every attempt, failed and rejected ones too. Each step expands to its details: log excerpt, agent transcript, test results, PR, QA and prod releases. The review happens here.
* **Actions:** approve, reject, retry, ignore this error, and pause self-healing for a project.
* The history lives in Postgres. The incident keeps its own short log excerpt, because CloudWatch deletes logs after 30 days.

**Order of work:** (1) detection, incidents and the Fixes page with "Fix this" (built); (2) the test proof in the worker (built); (3) QA from the PR branch and the single approval (built); (4) watching prod and automatic rollback; (5) the two safeguards above, then automatic starts.

**Not covered:** bugs that log nothing, such as a wrong result with a 200 response. Those need e2e tests or a report from a user.

## 5. Chat over projects (R2): LangGraph orchestrator

The chat is an agentic system in its own right. It routes between many projects' MCP tools, asks for confirmation, delegates to the factory and keeps memory. So it gets a real agent framework: **LangGraph**, hosted on **AgentCore Runtime**. AgentCore is framework-agnostic and runs LangGraph containers as-is.

### 5.1 Why Python for this one component
* `langgraph-checkpoint-aws` provides **`AgentCoreMemorySaver`**, a LangGraph checkpointer backed by AgentCore Memory. It is Python-only today. We need a checkpointer that lives **in AWS**, because the graph pauses for every tool call (§5.2) and Poof's Postgres is on localhost, out of reach.
* Python LangGraph is the more mature edition: `interrupt()`, `langchain-mcp-adapters`, and the bigtool and tool-retrieval patterns.
* You already ship Python (FastAPI in prompt-craft-arena and blindbench).
* Everything else stays TypeScript. The orchestrator is an isolated container behind the run-event schema, which is shared as JSON Schema.

### 5.2 Graph

```mermaid
flowchart LR
  START((start)) --> ctx[load_context<br/>projects, long-term memory]
  ctx --> sel[select_tools<br/>retrieve top-k tools for this turn]
  sel --> agent[agent<br/>Claude via Bedrock, tools bound]
  agent -->|no tool calls| END((end))
  agent -->|tool calls| guard{needs confirmation?<br/>confirm patterns, factory.merge/promote}
  guard -->|yes| confirm[confirm<br/>interrupt → owner approves/edits/rejects]
  guard -->|no| bridge
  confirm --> bridge[tool_bridge<br/>interrupt → local API executes → resume]
  bridge --> agent
```

* **State:** `messages`, `active_project` (optional scope, e.g. from the widget), `available_tools` (schemas sent by the API each turn), `pending_calls`.
* **Tools:** namespaced `<project>__<tool>`, from each local MCP server's `tools/list`, plus Poof's own tools: `factory.start_run`, `factory.status`, `factory.approve`, `projects.list`. The API discovers them and sends the schemas in the invocation payload. The graph binds them dynamically.
* **`select_tools`:** once there are many projects, binding every tool hurts accuracy, so this node retrieves the top-k relevant tools (embedding search over tool descriptions, the "bigtool" pattern). After hosting it is replaced by AgentCore Gateway's semantic search.
* **`tool_bridge` = the local tool bridge, built with LangGraph `interrupt()`:**
  1. The graph pauses and returns `{interrupt: {kind: "tool_calls", calls: [...]}}` to the Poof API.
  2. The API runs each call against the local MCP server (or its own `factory.*` handler).
  3. The API re-invokes the runtime with `Command(resume=results)` on the same thread. The checkpointer restores state and the graph continues.

  Every hop is plain request/response, so no long-lived socket is needed for chat. The pause can also last as long as needed, which matters for `confirm`, where you might answer from the widget minutes later.
* **`confirm`:** the same `interrupt()` mechanism, shown as an approval card in the chat (approve / edit args / reject).
* **Tool results are untrusted:** they are wrapped as data, the agent's system prompt says so, and calls that change state always pass through `guard`.

### 5.3 Model choice for the chat (important)
The **Claude subscription token can't be used here.** It authenticates Claude Code and the Agent SDK, and Anthropic directs developer integrations like a LangChain app to API-key auth. So:
* **Default: `ChatBedrockConverse` with Claude (latest Sonnet) on Bedrock.** It authenticates with the AgentCore Runtime's **IAM execution role**, so there are no keys to manage, it's in the same account, and costs go on the AWS bill. Needs Bedrock model access enabled in the region.
* Alternative: `ChatAnthropic` with an Anthropic API key from AgentCore Identity.
* The **factory keeps using the subscription** through Claude Code (§4.5). Coding is where most tokens go, so most usage still rides on the subscription.

### 5.4 Memory, deploy, observability
* **Short-term:** `AgentCoreMemorySaver` checkpointer, `thread_id = chatId`.
* **Long-term:** AgentCore Memory long-term strategies (facts and preferences, e.g. "form-filler's prod data is synthetic"), read in `load_context`.
* **Deploy:** a `bedrock-agentcore` Python SDK entrypoint (`BedrockAgentCoreApp`, `@app.entrypoint`) wraps `graph.invoke` / `astream`. The container is built by CDK and pushed to ECR. Streaming tokens go back to the API, then to the browser.
* **Observability:** OpenTelemetry → AgentCore Observability (CloudWatch). Optional LangSmith or Langfuse tracing via an env flag.
* **After hosting:** `tool_bridge` is replaced with an MCP client (`langchain-mcp-adapters`) pointed at **AgentCore Gateway**. The rest of the graph is unchanged.

## 6. The poof widget (R4)

* Added by the bootstrap PR: `<script src="http://localhost:4000/w.js" data-project="recipe-ai" defer></script>`. The Poof origin is configurable, so it becomes `https://poof.<domain>` later.
* **Shadow DOM** circle, plus an **iframe to `localhost:4000/widget`**. The iframe is same-site with every `localhost:*` project, so `__poof_sid` works and tokens never enter project JS. Host and iframe talk over `postMessage` with an origin allowlist from the registry.
* Shown only when the owner is logged in.
* Context capture: URL and route, the picked element (snippet, selector, component and source when dev metadata exists), console errors, failed requests, viewport, optional screenshot.
* **Env awareness:** the widget knows whether it's on the `-qa` or `-prod` port. On QA it shows "promote this build?" when a run is waiting at the prod gate. On prod it offers "fix / build something".
* Tabs: Prompt → Live run → Review (diff, QA link, Approve) → History. Below the mobile breakpoint it becomes a bottom sheet.

## 7. Data model (Postgres)

```
owner(github_user_id, login, created_at)                         -- exactly one row
projects(id, slug, name, icon, repo_provider, repo_path, manifest jsonb, bootstrap_state, created_at)
environments(id, project_id, name, port, health_path, live_sha, prev_shas text[], process_state)
agent_connections(id, agent, auth_kind, label, secret_id, owns_secret, is_default, status, status_detail,
                  plan, credential_set_at, last_checked_at, last_used_at)     -- D29, value only in Secrets Manager
projects += agent_connection_id, max_budget_usd, max_turns, disallowed_tools text[]   -- D30
runs(id, project_id, origin, prompt, context_s3, state, phase, branch, pr_url, merged_sha,
     usage jsonb, created_at, updated_at)
run_events(run_id, seq, type, payload jsonb, s3_ref, ts)
approvals(id, run_id, gate, status, payload jsonb, decided_at)  -- plan | code | prod | permission
deploys(id, project_id, env, sha, status, started_at, finished_at, log_ref)
incidents(id, project_id, env, source, error_type, fingerprint, message, excerpt, status, count,
          first_seen, last_seen, live_sha, resolved_at)          -- D40
log_cursors(name, read_to)                                       -- D40: how far the logs were read
runs += incident_id, merged_at                                   -- D40: one run per attempt
runs += fix_run_id; projects += qa_secrets_isolated               -- D44
```

## 8. Cross-cutting concerns

### 8.1 Auth
A GitHub App with "Request user authorization (OAuth)" enabled. Its callback is `http://localhost:4001/auth/github/callback`. Only the allowlisted GitHub user id may log in, and the session is an HttpOnly `__poof_sid` cookie. The same App is installed on your repos (contents, pull requests, checks: read/write) and mints the factory's per-repo tokens.

### 8.2 Secrets
* Local `.env`: GitHub App id, private key path, AWS profile.
* AWS: the Claude token in AgentCore Identity.
* The worker gets only the Claude token and a 1-hour, single-repo GitHub token.
* Local AWS credentials come from **`aws login --profile poof`**, browser sign-in to the AWS project. They last 12 hours and renew for up to 90 days, with no long-lived keys. (IAM Identity Center is not available in the new AWS experience.) The Poof API can later assume a narrower `poof-local` role from that profile.

### 8.3 Mobile in the localhost phase
A phone can't reach `localhost`. Until hosting, "mobile" means the shell and widget are fully responsive (test in desktop device emulation). Optional: bind to the LAN IP for testing on a real phone over home Wi-Fi. Push approvals arrive with hosting.

### 8.4 AWS account strategy (D13: trade-offs)

| | **One account** | **Two accounts (dev + prod) under AWS Organizations** |
|---|---|---|
| Setup | Minutes | A second AWS *project* (new AWS experience) + 2 CDK bootstraps (~1 h once) |
| Blast radius | A dev experiment (bad IAM policy, runaway loop) can touch the *real* vault, Claude token and data | Dev can't touch prod resources or secrets |
| Cost visibility | Tags and budgets only | Separate bill per account, plus a hard budget alarm on dev |
| Quotas | Dev and prod share AgentCore and Bedrock quotas | Separate quotas |
| Day-to-day | One profile | Switch profiles. CDK stages make deploys `--context env=dev\|prod` |
| When it pays off | Single user, nothing in prod yet | Once Poof is hosted and actually deploys your projects to prod |

**Recommendation:** start with **one account** (`poof`) for the localhost POC, because there is no real prod yet. Keep it clean: use `aws login` instead of IAM-user keys, a **spend limit / budget alarm** (the project is on the FREE plan with $100 credits until 2027-06-24), tags on everything, and **CDK stacks parametrized by stage**. When we move to hosted Render plus real prod, create a second AWS project (`poof-prod`) and deploy the same stacks there. The cost of splitting later is low if we design for it now.

### 8.5 Observability and isolation
* AgentCore Observability traces each phase, and per-run tokens and cost go on `runs.usage`.
* **Container logs (D38):** Docker's `awslogs` driver in non-blocking mode, so a CloudWatch outage drops log lines instead of stopping containers. The hosts' roles can only add to their own log group. Caddy's error lines leave out request headers and query strings (origin secret, OAuth codes). The API logs route patterns, never URLs, bodies or headers.
* One microVM per phase. The execution role is scoped to the run's own S3 prefix via `aws:AgentCoreRuntimeSourceSid`.

## 9. Repo layout and phased plan

```
poof/
  apps/shell/            # :4000 — catalog, runs, approvals, settings, widget iframe, w.js
  apps/api/              # :4001 — auth, registry, orchestrator, supervisor, poller, QA runner
  packages/widget/       # w.js host script (Shadow DOM, picker, context)
  packages/manifest/     # poof.yaml schema (zod)
  packages/events/       # run-event schema (shared API ↔ worker ↔ UI)
  packages/providers/    # GitProvider (github), DeployTarget (local; render later)
  packages/mcp/          # @poof/mcp helper (chat phase)
  agents/factory/        # worker image → ECR → AgentCore Runtime
  agents/orchestrator/   # chat agent (chat phase)
  infra/aws/             # CDK: ECR, AgentCore runtime, Identity, S3, IAM, budget (stage-parametrized)
  docker-compose.yml     # poof's own postgres
  package.json           # npm workspaces
```

### 9.1 Tech stack (D15)

Your own recent public repos:

| Repo | Frontend | Backend | Other |
|---|---|---|---|
| `form-filler` | Next.js (App Router), TS | Next route handlers | Anthropic SDK |
| `compare-forntier-models` (blindbench) | Next.js 14, Tailwind, Radix (shadcn-style), Recharts | NestJS, Prisma, BullMQ + Redis; FastAPI gateway | npm workspaces, docker compose |
| `prompt-craft-arena` | Vite + React 18, zustand | FastAPI (Python, uv) | Vitest + **Playwright e2e** |

Next.js shows up in 2 of 3, npm workspaces and Tailwind/Radix in your newest monorepo, and NestJS + Prisma for your Node backend. The choice:

* **Shell:** Next.js (App Router) + TypeScript + Tailwind + shadcn/ui (Radix). The widget iframe page is a route in the shell. `w.js` is built separately with esbuild, so it's a small vanilla bundle with no React on the host page.
* **API:** NestJS + Prisma on Postgres. NestJS WebSocket gateway for browser streaming. Jobs use **pg-boss**, which runs on Postgres, so Poof needs no Redis. (BullMQ is a drop-in alternative if you prefer it.)
* **Monorepo:** npm workspaces. A small Turborepo layer is optional.
* **Agents:** factory worker in TypeScript with the Claude Agent SDK. **Chat orchestrator in Python with LangGraph + LangChain** (`langgraph`, `langchain-aws`, `langgraph-checkpoint-aws`, `bedrock-agentcore`), managed with uv.
* **Infra:** AWS CDK in TypeScript.
* **Tests:** Vitest + Playwright (Poof itself). Projects get Playwright via the bootstrap run.

Note: `prompt-craft-arena` already has Playwright e2e and Vitest. The bootstrap run should **detect and reuse existing tests** rather than add new ones. The "no tests" assumption (D10) is per project, not global.

| Phase | Scope | Exit criterion |
|---|---|---|
| **0: Foundations** | Monorepo, docker Postgres, GitHub App login, register an existing repo, home page linking to ports, CDK for ECR + runtime + S3 + IAM | Log in with GitHub; see projects; open one on its port |
| **1: Factory core** | Worker on AgentCore with the subscription token; WebSocket event stream; implement → verify → PR; code gate → merge; GitHub polling | Prompt in shell → merged PR on a real repo |
| **2: Local environments** | LocalTarget supervisor (qa and prod ports), QA runner with smoke fallback, prod gate, rollback | Merged PR → QA instance → smoke passes → approve → prod instance |
| **3: Bootstrap + widget** | Bootstrap run (tests, `poof.yaml`, widget tag); widget picker, context, live run, approvals | Fix a UI bug from inside a project; QA runs real e2e tests |
| **4: Chat** | LangGraph orchestrator on AgentCore; interrupt-based tool bridge; confirm cards; AgentCore Memory checkpointer; Bedrock Claude | Ask a question using two projects' tools, then start a run from chat |
| **5: Hosted** | Render + subdomains, webhooks, AgentCore Gateway targets, push notifications, second AWS account | Same flows, from a phone |

## 10. Open questions

None blocking. Defaults taken (change any time):
* **E2E and the LLM:** Playwright tests mock the Anthropic call by default. One `@live` test runs only in QA verify before the prod gate.
* **AWS region: `eu-north-1` (Stockholm)** (D22). It is the region your AWS project was created in, and an organization policy **denies other regions** (e.g. AgentCore in `eu-central-1` is blocked). Checked: AgentCore Runtime responds in `eu-north-1`, and Bedrock offers Claude through `eu.*` and `global.*` inference profiles (e.g. `eu.anthropic.claude-sonnet-5`). Use the `eu.` profiles so data stays in the EU. AWS CLI profile: `poof`.

## 11. Pilot: form-filler

form-filler is a good first pilot: a single Next.js (App Router) app, `process` runtime, no database, and `lint` + `typecheck` scripts already in place. It uses `@anthropic-ai/sdk` and has a `prepare` postinstall script and `.env.example`.

**Registration (phase 0):** pick `EmilGo25/form-filler` in the shell. Poof seeds `~/.poof/secrets/form-filler/{qa,prod}.env` from `.env.example`, and you fill in `ANTHROPIC_API_KEY`.

**Bootstrap PR (phase 3; the first runs in phases 1–2 use the smoke fallback):**

```yaml
# poof.yaml
name: form-filler
repo: { provider: github, path: EmilGo25/form-filler }
runtime:
  mode: process
  install: npm ci            # also runs `prepare` (scripts/postinstall.mjs)
  build: npm run build
  start: npx next start -p $PORT   # package.json hard-codes -p 3000; poof overrides
  health: /
envs:
  prod: { port: 3010 }
  qa:   { port: 3011 }
factory:
  plan_gate: auto
  verify: npm run lint && npm run typecheck && npm test
  e2e: npx playwright test   # BASE_URL injected
```

It also adds:
* A Playwright smoke suite: home renders, uploading a sample PDF shows the form fields, the filled PDF downloads, no console errors. The LLM call is mocked unless tagged `@live` (§10).
* Vitest for `lib/` helpers, plus `test` / `test:e2e` scripts.
* The widget, via `next/script` in `app/layout.tsx`, pointed at `NEXT_PUBLIC_POOF_ORIGIN` (default `http://localhost:4000`).

**Pilot milestones:**

| Phase | Milestone on form-filler |
|---|---|
| 0 | It appears on the Poof home page. Clicking it opens `localhost:3010`. |
| 1 | From the shell: "add a 'clear all fields' button" → PR → you approve → merged. |
| 2 | Merge → `:3011` rebuilt at the merged SHA → smoke crawl passes → you approve prod → `:3010` updated. A rollback drill works. |
| 3 | The bootstrap PR is merged. In the widget on `:3010` you pick a button and say "make this primary-colored" → fast-lane run → QA e2e green → promote. |
| Publish (D37) | The proposal PR is approved on the Publish page → form-filler's QA and prod are live at their own CloudFront addresses → a merge reaches QA, its tests pass, and you promote it to prod, watched stage by stage → rollback works. |
| 4 | Chat: "what fields does form-filler detect on this PDF?" (via a small MCP tool added to form-filler) → then "add support for date fields" → `factory.start_run` with a confirm card. |

---
### Sources
- LangGraph + AgentCore Memory checkpointer: https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/memory-integrate-lang.html · https://pypi.org/project/langgraph-checkpoint-aws/
- AgentCore Runtime sessions: https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-sessions.html
- Claude Code remote sessions on AgentCore: https://aws.amazon.com/blogs/machine-learning/extend-claude-code-to-remote-sessions-on-amazon-bedrock-agentcore-with-security-controls/
- Hosting coding agents on AgentCore: https://aws.amazon.com/blogs/machine-learning/its-safe-to-close-your-laptop-now-hosting-coding-agents-on-amazon-bedrock-agentcore/
- AgentCore Gateway: https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/gateway.html · semantic search: https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/gateway-using-mcp-semantic-search.html
- AgentCore inbound/outbound auth: https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-oauth.html
- Claude Code auth / legal: https://code.claude.com/docs/en/authentication · https://code.claude.com/docs/en/legal-and-compliance
- OpenHands SDK: https://arxiv.org/abs/2511.03690 · Open SWE: https://blog.langchain.com/open-swe-an-open-source-framework-for-internal-coding-agents
- stagewise: https://www.ycombinator.com/launches/O3M-stagewise-the-frontend-coding-agent-for-production-codebases · react-grab: https://github.com/CQ-Tools/react-grab
- claudecodeui: https://github.com/siteboon/claudecodeui · HAPI: https://github.com/DullJZ/hapi

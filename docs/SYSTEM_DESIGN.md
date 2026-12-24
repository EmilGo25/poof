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
| D20 | **Project secrets: QA and prod share keys for now** (e.g. one `ANTHROPIC_API_KEY`) | The `~/.poof/secrets/<project>/<env>.env` layout already supports separate keys later with no design change. |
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
| D36 | **Alarms and self-healing for the hosted Poof**: SNS topic `poof-alerts-<stage>` (owner's email subscribed out of band with `scripts/subscribe-alerts.sh`, never in the repo) gets every alarm and its recovery. The host reboots on instance status-check failure and is recovered onto healthy hardware on system status-check failure. A Lambda in the project Region checks `https://<CloudFront>/api/health` every 5 minutes (alarm after 2 failures or missing data). The factory runtime alarms on SystemErrors, Errors and Throttles. The runtime's log groups keep 30 days. On the host, Docker health checks (API, shell, Postgres) plus `poof-heal.timer` restart unhealthy containers. The host has termination protection, and its root disk survives termination (set by `deploy-host.sh` via the EC2 API, because changing it in CloudFormation shows as a possible instance replacement) | No us-east-1 resources: CloudFront's own metrics live only there, so the site check runs from the project Region instead. ≈$1/month (8 alarms, Lambda within the free tier). Still a single instance: an AZ outage means downtime until it recovers. |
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
* Input: `workerInvocationSchema` in `packages/events` (`{runId, phase, prompt, repo{fullName, baseBranch, token}, branch, verify?, context?, author}`). Output: `RunEvent`s as SSE on the `/invocations` response (D24); the run ends with one `phase_result`.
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

interface DeployTarget {              // LocalTarget now, RenderTarget later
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

**Smoke fallback** (until bootstrap is merged): QA verify does a headless crawl of the health path and the links it finds from `/`. It fails on non-2xx responses, uncaught errors or console errors.

### 4.5 Claude subscription authentication (owner only)

* **POC:** run `claude setup-token` locally and add it in Settings → Connections. It is stored in AWS Secrets Manager (D29) and never shown again. Connections can be tested, replaced, made default and deleted.
* **Later:** a guided login inside Poof, where a worker session runs `setup-token` and Poof relays the URL and code.
* Policy: individual use only (D1). API-key or Bedrock connections are the path if Poof ever has other users.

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

# Publish: system design

Publish takes a registered repo and turns it into a running service on AWS with a QA and a prod address. The owner approves every step that changes something. This document describes Publish as built in v1 (decision D37). `docs/SYSTEM_DESIGN.md` §4.6 holds the decision and its alternatives; this is the engineering view: components, flows and deep dives.

**In one paragraph.** A run is a fixed list of stages stored in Postgres. A tick-based engine in Poof's API advances each active run one stage at a time. Only one stage is agentic: the factory agent writes a Dockerfile, a health endpoint and a closed `deploy:` spec in a PR. Everything after that is deterministic:
- CodeBuild computes a `cdk diff` of the project's own stack;
- the owner approves it;
- CodeBuild applies it and builds the image;
- the app is released to QA: on AWS Lambda for apps with `runtime: lambda` (D43), or on the projects host with a blue/green swap for `ec2`;
- the owner promotes it to prod.
Merges to the default branch release automatically. Rollback re-releases an earlier image.

---

## 1. Scope

| | v1 (built) | Later |
|---|---|---|
| App shape | one public HTTP service: Node.js on Lambda (scales to zero), or a container on the projects host with optional Postgres | workers, cron, buckets, more services |
| Environments | QA + prod per project, on one shared projects host | per-project hosts or Fargate |
| Agent | proposal only (make the repo deployable) | read-only AWS MCP tools (docs, pricing, logs), failure diagnosis |
| Owner gates | approve AWS changes, set secrets, promote, roll back | cost estimate on the approval screen |
| Tests | QA check: health path and home page through CloudFront | the project's own e2e suite with screenshots |
| Integrations | none | a GitHub App per project (manifest flow), guided OAuth |

---

## 2. Big picture

```mermaid
flowchart LR
  owner([Owner]) -->|Publish page| shell[Shell · Next.js]
  shell --> api[API · NestJS]
  subgraph poofhost[Poof host]
    api --> engine[Publish engine<br/>tick + stage handlers]
    engine <--> db[(Postgres<br/>runs · run_stages · releases)]
  end
  engine -->|proposal| worker[Factory worker<br/>AgentCore · Claude Agent SDK]
  worker -->|branch + PR| gh[(GitHub repo)]
  engine -->|read poof.yaml, merge, zipball| gh
  engine -->|specs, sources| s3[(S3 artifacts)]
  engine -->|diff / deploy| apply[CodeBuild apply<br/>Poof's CDK at Poof's commit]
  engine -->|docker build| build[CodeBuild build<br/>ARM, privileged]
  apply -->|CloudFormation, exec role| stack[Per-project stack<br/>ECR · CloudFront ×2 · secrets · params]
  build -->|push| stack
  engine -->|SSM SendCommand| phost[Projects host<br/>release.sh]
  phost -->|pull image, read spec + secrets| stack
  users([Project users]) --> cf[Project CloudFront<br/>QA / prod] --> phost
```

All AWS calls from the API go through one interface, `ProjectsCloud` (`apps/api/src/publish/cloud.ts`). The engine never calls an AWS SDK directly, and the tests swap in a fake.

### Where things live

| Part | Code |
|---|---|
| Stage graph (data) | `apps/api/src/publish/graph.ts` |
| Engine and stage handlers | `apps/api/src/publish/publish.service.ts` |
| HTTP routes | `apps/api/src/publish/publish.controller.ts` |
| AWS boundary | `apps/api/src/publish/cloud.ts` |
| Proposal prompt | `apps/api/src/publish/proposal.ts` |
| Deploy spec schema | `packages/manifest/src/deploy.ts` |
| Shared AWS names | `packages/manifest/src/aws-names.ts` |
| Per-project CDK stack | `infra/projects/lib/project-stack.ts` |
| Platform (host, CodeBuild, roles) | `infra/aws/lib/projects-platform.ts` |
| Host scripts (release, backup, heal) | `infra/projects-host/` |
| Release to Lambda | `apps/api/src/publish/lambda-release.ts` |
| Lambda packer and startup shim | `infra/lambda-runtime/` |
| Publish page | `apps/shell/src/app/projects/[slug]/publish/` |

---

## 3. Runs and the stage graph

There are four kinds of run. Each one is a fixed list of stages, created up front, in order.

```mermaid
flowchart TB
  subgraph publish[publish: first time]
    direction LR
    ra[Repo access] --> pr[Proposal PR<br/><i>agent</i>] --> lc[Log check] --> pv[Preview<br/>cdk diff] --> ap{{Approval}} --> mg[Merge] --> ay[Apply]
  end
  subgraph release[release: on merge]
    direction LR
    sc[Spec check] --> pv2[Preview] --> ap2{{Approval}} --> ay2[Apply]
  end
  subgraph tail[shared tail]
    direction LR
    bd[Build] --> se{{Secrets}} --> rq[Release QA] --> tq[Test QA] --> pm{{Promote}} --> rp[Release prod] --> vp[Verify prod]
  end
  ay --> bd
  ay2 --> bd
  subgraph rollback[rollback: one env]
    direction LR
    rr[Release env] --> rv[Check env]
  end
  subgraph unpublish[unpublish: whole app]
    direction LR
    ds[Delete AWS stack] --> fb[Final backup] --> td[Take down] --> cu[Clean up]
  end
```

Hexagons are **gates**: the run waits there for the owner.

| Stage | Kind | What it does | External work it tracks |
|---|---|---|---|
| Repo access | check | the Poof GitHub App can reach the repo; otherwise waits with an install link | none |
| Proposal PR | agent | the factory agent makes the repo deployable and opens a PR; `no changes` skips Merge | agent run, in-process |
| Log check | check | reads the agent's report on which critical and high failures the app logs; gaps, or no report, show as a warning on Approval and Promote. Never fails | none |
| Spec check | check | reads `poof.yaml` at the new commit; an unchanged `deploy:` skips Preview, Approval and Apply | none |
| Preview | job | uploads the spec, runs `cdk diff` in CodeBuild, stores the extracted diff | CodeBuild build id |
| Approval | gate | the owner reviews the PR, spec and diff; Reject closes the PR | approval row |
| Merge | job | merges the proposal PR, or notices it was merged on GitHub | none |
| Apply | job | runs `cdk deploy` of the project stack in CodeBuild, then records URLs, spec and secret names | CodeBuild build id |
| Build | job | zips the repo at the commit, builds the image in CodeBuild, pushes it to the project's ECR repository | CodeBuild build id |
| Secrets | gate | waits until every secret the spec names has a value | none |
| Release QA / prod | job | `ec2`: SSM runs `release.sh <project> <env> <tag>` on the projects host. `lambda`: a new revision, checked, then given the traffic (§10b) | SSM command id, or the Lambda revision id |
| Test QA / Verify prod | check | the health path and `/` answer through the env's CloudFront address | none |
| Promote | gate | the owner tries QA and promotes; declining ends the run | approval row |
| Delete AWS stack | job | `cdk destroy` of the project stack in the apply job (unpublish) | CodeBuild build id |
| Final backup | job | dumps each environment's database to S3 (unpublish) | SSM command id |
| Take down | job | removes the project's routes, containers, networks and data from the projects host (unpublish) | SSM command id |
| Clean up | check | deletes the release records, checks the secrets are gone, resets the project (unpublish) | none |

**Why Apply comes before Build:** the project stack creates the ECR repository the build pushes to.

**Why rejection is final:** rejecting closes the PR and ends the run, and Retry refuses a rejected run. Starting over opens a new run with a new PR.

---

## 4. Deep dive: the engine

### 4.1 One step at a time

```mermaid
sequenceDiagram
  participant T as tick (every 5 s)
  participant E as advance(run)
  participant DB as Postgres
  participant H as stage handler
  participant AWS as ProjectsCloud
  T->>E: each active run
  E->>DB: load run + stages
  E->>E: currentStage = first not passed/skipped
  E->>H: handle(stage, run, external)
  alt no external id yet
    H->>AWS: start job (StartBuild / SendCommand)
    H-->>E: running, external = {buildId}
  else job started earlier
    H->>AWS: job status
    H-->>E: running | passed(+output) | failed(+log tail)
  end
  E->>DB: persist status, detail, output, external, skips
  E->>DB: emit "status" event (SSE to the page)
  opt passed or skipped
    E->>E: loop to the next stage (at most 30 per call)
  end
  E->>DB: finish(): derive run state, project publish state
```

- **A handler returns a `StepResult`:** `running` or `waiting` (with an optional detail and external ids), `passed` (with output, run data and stages to skip), or `failed` (with a detail and a log tail). The handler never writes stage rows itself; `persist()` does.
- **Run data** (`runs.data`) carries what later stages need: `sha`, `specRef`, `spec`, `specKey`, `tag`, `mergedSha`.
- **Skips are checked against the graph.** A stage may only skip what `STAGES[key].mayskip` lists, and the engine throws if it tries anything else.
- **Run state is derived, never set by hand.** `runState(stages)` gives `running`, `waiting`, `awaiting_approval`, `awaiting_promotion`, `live`, `failed` or `rejected`. A gate stage that fails means `rejected`.

### 4.2 Resumable by construction

Every stage that waits on AWS stores the job's id in `run_stages.external` before returning `running`. After an API restart, the next tick asks AWS about that same build or command instead of starting a new one. A deploy that was running during a restart keeps running, and the run picks it up.

The one exception is **Proposal**. The agent call runs inside the API process (`this.agents`). If the API restarts mid-proposal, the stage starts the agent again from the beginning, on the same branch.

### 4.3 Gates are just stages

A gate returns `waiting`. The owner's action is a row in `approvals` (`gate: publish | promote | fix`) or a `setAt` on a `project_secrets` row. The command endpoints (`approve`, `reject`, `setSecret`) update that row and call `advance()` straight away, so nothing waits for the next tick.

This is the same human-in-the-loop pattern as LangGraph's `interrupt()`: state is checkpointed in Postgres, and an approval resumes from the same stage. The upgrade path, once there's more than one API instance, is a Lambda Durable Function waiting on a callback.

### 4.4 Concurrency

- At most one active run per project: `requireIdle()` checks before start and rollback.
- Within a process, a `busy` set stops two `advance()` calls from working on the same run at once.
- v1 assumes **one API instance**. Two instances could both start the same job. Multiple instances need a row lock (`SELECT … FOR UPDATE SKIP LOCKED`) or a durable workflow.

### 4.5 Release on merge

`watchMerges` runs every 60 s while Publish is enabled. For each published project with no active run, it reads the default branch head. If the head differs from `releasedSha` and the last run didn't already try it, it starts a `release` run. A commit that failed isn't retried automatically; the owner retries it.

---

## 5. Deep dive: the agentic proposal

The proposal is the only stage where a model decides what to do. It's bounded on every side:

| Boundary | How |
|---|---|
| Task | fixed prompt (`proposal.ts`) derived from the deploy skill: Dockerfile for arm64, non-root, `$PORT`; a fast health endpoint; a `deploy:` section with only the allowed keys; logging for critical and high failures that aren't logged (D39) |
| Tools | the factory worker on AgentCore (Claude Agent SDK); the same worker that implements factory runs |
| Repo access | a 1-hour installation token for this one repo, passed in the invocation, never logged |
| AWS access | none. The agent writes a spec; Poof validates it and runs CDK itself |
| Output | a branch `poof/publish-<run>` and a PR. Outcome is `pr_opened`, `no_changes` (the repo is already deployable, so Merge is skipped) or `failed` |
| Review | the owner sees the PR, the parsed spec and the exact `cdk diff` before anything is created |

---

## 6. Deep dive: the deploy spec

The spec is written by an agent and turned into AWS resources, so it's **closed**: a strict Zod schema (`packages/manifest/src/deploy.ts`) where unknown keys are errors.

```yaml
deploy:
  runtime: lambda              # or ec2; a spec without it runs on ec2
  services:                    # exactly one in v1, must be public
    - name: web                # [a-z][a-z0-9-]{0,30}
      port: 3000               # inside the container
      health: /api/health      # path starting with /
      dockerfile: Dockerfile   # relative, inside the repo
      context: .
      memory: 512              # MiB, 128–1024; ec2 only
      env: { NODE_ENV: production }   # plain values, one line each
      secrets: [OPENAI_API_KEY]       # names only; values set on the Publish page
      migrate: npx prisma migrate deploy   # ec2 only
  postgres: { version: 17 }    # ec2 only; 16 or 17; Poof sets DATABASE_URL
```

- **Runtime (D43).** The proposal agent writes `lambda` for new apps unless the app needs what only the host has: another language than Node.js, Postgres, a migrate command, files it must keep, or work outside a request. The schema rejects `postgres` and `migrate` on `lambda`.

- **Reserved env** (`PORT`, `DATABASE_URL`, `POOF_ENV`, `POOF_PROJECT`, `POOF_RELEASE`) is set by Poof and can't be overridden. A name can't be both an env var and a secret.
- **Paths** must be relative and can't contain `..`.
- **Size:** the spec is stored as an SSM parameter and must fit in 4 KB.
- The same schema runs in the API before Preview, in the CDK app during apply, and on the host as JSON read by `release.sh`.

---

## 7. Deep dive: preview, approval and apply

```mermaid
sequenceDiagram
  participant E as Engine
  participant S3 as S3 artifacts
  participant CB as CodeBuild apply
  participant CFN as CloudFormation
  E->>S3: specs/<project>/<run>.yaml  ({name, deploy} as JSON)
  E->>CB: StartBuild(mode=diff, spec key, Poof commit)
  CB->>CB: checkout Poof at that commit, npm ci, cdk diff -c manifest=… 
  CB-->>E: log → extractDiff() (account ids masked) → Preview output
  Note over E: Approval gate: the owner sees PR, spec, diff
  E->>CB: StartBuild(mode=deploy, same spec key, same commit)
  CB->>CFN: cdk deploy PoofProject-<project>-<stage>
  CFN->>CFN: acts as the CFN exec role (scoped to poof-proj-* resources)
  CB-->>E: stack outputs → qaUrl, prodUrl; spec + secret names recorded
```

- **Pinned stack code:** the apply job checks out Poof at the commit the running API was built from (`POOF_COMMIT`), so the diff the owner approved and the deploy that follows come from the same code.
- **Same spec object:** Apply reuses the spec key that Preview uploaded. What you approved is what gets applied.
- **Least privilege:**
  - the CodeBuild apply role can manage only project stacks, pass the CloudFormation execution role, read the platform's parameters and upload templates to the CDK bucket;
  - the execution role can only touch resources named for projects (`poof-proj-*` repositories, project secrets and parameters), plus CloudFront distributions.
- **The diff is redacted** before it's stored: `extractDiff()` keeps the stack section and replaces 12-digit numbers with `<account>`.

---

## 8. Deep dive: build

- The engine downloads a zipball of the repo at the exact commit and puts it in S3 at `sources/<project>/<tag>.zip`. CodeBuild never gets a GitHub token.
- **CodeBuild build** (ARM, small, privileged for `docker build`, 30-minute timeout) builds the Dockerfile from the spec and pushes `poof-proj-<stage>-<project>:<tag>`.
- **The tag** is `<sha7>-<random8>`, unique per build, so a rebuild of the same commit never overwrites an image that's already running.
- **This build runs untrusted code**, because a Dockerfile `RUN` executes whatever the repo says. Its role can push only to that project's repository: no secrets, no other AWS access.
- **ECR lifecycle** keeps each project's last 20 images, which is the rollback window.

---

## 9. Deep dive: the per-project stack and the request path

`PoofProject-<project>-<stage>` (`infra/projects/lib/project-stack.ts`) contains:

| Resource | Purpose |
|---|---|
| ECR repository | the project's images (last 20 kept) |
| Secrets Manager secrets | one per secret name, created with a random placeholder; one more per name for an optional QA value; one database password per env if the spec has Postgres |
| CloudFront distribution × 2 | the QA and prod addresses (`*.cloudfront.net`) |
| SSM parameters | the spec (for the host), the QA and prod URLs |

```mermaid
flowchart LR
  u([User]) -->|HTTPS| cfq[CloudFront: project QA]
  cfq -->|HTTP + X-Poof-Origin secret<br/>+ X-Poof-Project: project.qa| caddy[Caddy on the projects host]
  caddy -->|no or wrong origin header| deny[403]
  caddy -->|map X-Poof-Project → upstream| app[proj-project-qa-<release> container]
  app --> pg[(proj-project-qa-db<br/>Postgres, own network)]
```

- **Origin lock:** the security group admits only CloudFront's origin-facing prefix list, and Caddy rejects any request without the shared origin secret header. The secret lives in Secrets Manager, and CloudFormation resolves it into each distribution's custom header.
- **Routing:** each distribution adds `X-Poof-Project: <project>.<env>`, and Caddy maps that header to the environment's current container.
- **Isolation:** each environment has its own Docker network, its own Postgres container with its data under `/var/lib/poof-projects/projects/<project>/<env>`, and its own memory limit.

---

## 10. Deep dive: release and rollback

`release.sh <project> <env> <tag>` runs on the projects host through SSM. It holds a per-environment lock (`flock`).

```mermaid
flowchart TB
  a[Read spec from SSM<br/>pull image from ECR] --> b[Write env file<br/>PORT, POOF_*, env, secrets<br/>mode 600, never on a command line]
  b --> c{Postgres in spec?}
  c -->|yes| d[Start / keep env's Postgres]
  c -->|no| e
  d --> e{migrate set?}
  e -->|yes, prod| f[pg_dump → S3 pre-migrate backup]
  f --> g[Run migration in a one-off container<br/>from the NEW image]
  e -->|yes, qa| g
  e -->|no| h
  g -->|fails| x[Stop: old version keeps serving]
  g --> h[Start new container beside the old one]
  h --> i{health path answers?}
  i -->|no| x
  i -->|yes| j[Render Caddy config → reload<br/>traffic moves to the new container]
  j --> k[Remove the old container]
```

- **Nothing changes for users until the switch.** Any failure before the Caddy reload leaves the old release serving.
- **The prod database is backed up before every migration** and the dump uploaded to S3. Separately, `backup.sh` dumps every environment's database daily at 03:45 UTC.
- **Ledger:** each release is a `releases` row (`live`, `superseded` or `failed`). The engine also records the live tag per environment in an SSM parameter, which is the reference for rebuilding a lost host.
- **Self-healing:** containers run with Docker's `unless-stopped` restart policy, so they come back after a reboot. `heal.sh` runs every minute and restarts a container after 3 failed health checks in a row.
- **Rollback** is a two-stage run (release, then check) for one environment, with an earlier release's image tag. It never rebuilds. The tag must still be in ECR, which keeps the last 20.
- **Known gap:** migrations only run forward. Rolling back past a schema change needs the pre-migration dump, which is a manual restore (see `docs/HOSTING.md`, Restore).

---

## 10b. Deep dive: apps on Lambda (D43)

Apps with `runtime: lambda` run on AWS Lambda Web Functions: an ordinary Node.js HTTP server that starts on the first request and stops when nobody uses it. An idle app has no running cost; what remains is its stored package (cents) and its secrets, which cost the same on either runtime.

```mermaid
flowchart LR
  u([User]) -->|HTTPS| cf[CloudFront<br/>same address as before]
  cf -->|signed request| live[endpoint: live] --> cur[current revision]
  api[Poof API] -->|signed health check| next[endpoint: next] --> new[new revision]
  code[(Lambda code bucket<br/>project/tag.zip)] --> cur & new
  cur -->|own role| sm[(this app's secrets)]
```

**Build.** The same Dockerfile and the same build job. Instead of pushing the image, `pack.mjs` takes the image's `WORKDIR` and its start command and makes a zip: `index.js` (Poof's startup shim), `app.json` and `app/`. The image must start with `node <file>` and unpack to at most 512 MB. System packages outside `WORKDIR` aren't carried over.

**Start.** The shim reads the secrets from Secrets Manager, with the QA rule of §11, sets the same env as on the host, puts the visitor's address back in the `Host` header, and runs the app in the same process. Secrets are never in the function's settings, where they would be readable in plain text.

**Release.** No CloudFormation, so it takes seconds:
1. create a revision from the package;
2. point the `next` endpoint at it and call the health path, up to 6 times;
3. point `live` at it.
Any failure before step 3 leaves the running version serving, and the stage shows the app's log. A revision whose app crashes still becomes active in Lambda, so only the health check tells. Rollback does the same with an earlier package.

**The stack owns the functions, Poof owns what is live.** The project stack creates both endpoints on a placeholder that answers 503, and never touches them again. Changing any endpoint property in `project-stack.ts` would make CloudFormation send every app back to the placeholder, so a test pins them.

**Moving an app between runtimes.** Change `runtime` in `poof.yaml` and merge. The addresses stay the same, so what browsers saved under them stays too. Apply adds the new resources and leaves both addresses alone. Each address moves when the app has been released on the new runtime in that environment: QA's at Release QA, prod's at Release prod, after you promote. Each move is one more `cdk deploy` of a few minutes. When the second has moved, the old runtime's resources in the stack are deleted. An app that leaves `ec2` keeps its containers and data on the projects host until it's unpublished, and rollback to a release built for the other runtime is refused.

**Limits:**
- a request can take at most 60 seconds, as through CloudFront today;
- only `/tmp` is writable, and it's lost when the app stops;
- no background work between requests;
- at most 10 copies of an app run at once, which bounds the cost of a public address.

**Logs** are in `/poof-projects/<stage>/lambda/<project>-<env>`, kept 30 days and deleted at unpublish. The Fixes page reads them like the host's. They aren't on the errors dashboard.

**Access:**
- only the app's own CloudFront address can call `live`, and only Poof's API can call `next`;
- each environment has its own role, which reads that app's secrets and writes its logs; prod's can't read QA's. A permissions boundary caps every such role.

---

## 11. Deep dive: secrets

```mermaid
sequenceDiagram
  participant O as Owner (Publish page)
  participant API as API
  participant SM as Secrets Manager
  participant H as Projects host
  Note over SM: Apply creates each secret with a random placeholder
  O->>API: PUT /projects/:slug/secrets/:NAME {value}
  API->>SM: PutSecretValue (value never logged or stored by Poof)
  API->>API: project_secrets.setAt = now (name + time only)
  API->>API: advance(active run): the Secrets gate passes when all are set
  O->>API: optional: the same call with env: qa
  API->>SM: PutSecretValue on the QA secret (project_secrets.qaSetAt = now)
  H->>SM: release.sh reads values into the env file at release time
```

- Values only ever go one way, from the browser to Secrets Manager. Poof stores the name and when it was set, and the page never shows a value again.
- Values must be a single line (1–8192 characters) because they end up in an env file.
- The Secrets gate is what stops a placeholder from reaching a running app.
- **QA can have its own values (D41).** Each name has a second secret, `<project>/qa/<NAME>`, which starts with the fixed text `poof:not-set`. On a QA release the host uses it once it's set, and the shared value until then. Any other error reading it stops the release, so QA never gets the shared value by accident. Prod never reads the QA secret.
- **On Lambda, QA loses access to the shared values (D44)** once every name has a QA value, because the app's code runs with its role's credentials. The next release run goes through preview, approval and apply once for it.
- **Apps published before D41** have no QA secrets in their stack yet. Their next release run goes through preview, approval and apply once, even if the spec is unchanged.

---

## 11b. Deep dive: unpublish

**Unpublish** takes the whole app down (QA and prod) and deletes its AWS resources. The owner starts it from the Publish page by typing the project's name; there's no gate after that. The project stays registered in Poof and can be published again from scratch.

```mermaid
sequenceDiagram
  participant E as Engine
  participant CB as CodeBuild apply
  participant H as Projects host
  participant AWS as SSM · Secrets Manager
  E->>CB: StartBuild(action=destroy, the project's recorded spec, Poof commit)
  CB->>CB: cdk destroy PoofProject-<project>-<stage>
  Note over CB: CloudFront ×2, ECR (with every image), secrets, URL and spec parameters go.<br/>Traffic and the site check stop here.
  E->>H: backup <project>: pg_dump each env → S3 postgres/<project>/<env>/final-<time>.sql.gz
  E->>H: release <project> --remove: routes, containers, networks, data directory
  E->>AWS: delete the per-env release records; DescribeSecret each project secret
  E->>E: project → not published; live releases → superseded; secret rows deleted
```

- **Partly deployed apps** can be unpublished too:
  - **A run waiting on you** (at approval, secrets or promote) doesn't block it. The page warns that the run will be cancelled, and the unpublish ends it: its waiting stage fails as cancelled and can't be retried.
  - **When Poof never recorded a spec,** because Apply failed part-way or the run never got past Secrets, the unpublish uses the spec of the last run that started Apply.
  - **While a stage is running in AWS,** unpublish waits until that stage finishes or fails; the page says why.
  - **An app with nothing in AWS** has nothing to unpublish.
- **Removing the project from Poof** (the red X on its gateway card) is possible once nothing of it is in AWS, either never published or unpublished. No run can be in progress or waiting, including a factory PR awaiting approval. It deletes the project's runs, history and settings in Poof; the GitHub repo isn't touched. The "anything in AWS?" check is shared with Unpublish (`publish/deployed.ts`).
- **Why this order:**
  - deleting the stack first removes CloudFront, so users and the site check stop reaching the app before anything on the host changes;
  - the final backup then captures the last writes;
  - the host data goes only after the backup succeeded.
- **The backup refuses to skip a database.** If a database container exists but isn't running, the backup stage fails, and nothing on the host is removed.
- **Apps on Lambda:** the functions and roles go with the stack, and the apply job then deletes the packages. The two host stages are skipped if the app never ran on the host.
- **Safe to retry:** each stage can run again. `cdk destroy` of a deleted stack, the removal script and the record deletion all succeed when there's nothing left.
- **The host command:** removal runs as `poof-projects release <project> --remove`, which hands off to `remove.sh`. The host's command list is fixed in its user data, which only runs at first boot, so a new command name would mean replacing the projects host.
- **What remains afterwards:**
  - the final database dumps, kept 30 days by the backups bucket's lifecycle rule;
  - the app's container logs in CloudWatch, until their retention expires (the logs of an app on Lambda are deleted);
  - the runs and the release history in Poof.
- **Secrets:** the Clean up stage checks every project secret with `DescribeSecret`. If one is only scheduled for deletion rather than gone, the stage says so, because a scheduled secret would block publishing the project again under the same name.
- **Permissions:**
  - the CloudFormation role already had delete rights on project resources;
  - the API gains only `ssm:DeleteParameter(s)` on the per-environment release records (`/poof-projects/<stage>/*/{qa,prod}/release`).

---

## 12. Data model

```mermaid
erDiagram
  projects ||--o{ runs : has
  projects ||--o{ releases : has
  projects ||--o{ project_secrets : has
  runs ||--o{ run_stages : "ordered stages"
  runs ||--o{ approvals : "gates"
  projects {
    string publishState "unpublished|publishing|published"
    json deploySpec "last applied spec"
    string qaUrl
    string prodUrl
    string releasedSha "commit live on prod"
  }
  runs {
    string kind "change|publish|release|rollback|unpublish|fix"
    string state "derived from stages"
    json data "sha, specRef, spec, specKey, tag"
    string prUrl
  }
  run_stages {
    string key
    int position
    string status
    string detail
    text output "log tail, diff"
    json external "AWS job ids (never sent to the browser)"
  }
  releases {
    string env "qa|prod"
    string imageTag
    string sha
    string status "live|superseded|failed"
  }
  project_secrets {
    string name
    datetime setAt "null until set"
    boolean qaAvailable "the stack has a QA secret"
    datetime qaSetAt "null: QA uses the shared value"
  }
  approvals {
    string gate "publish|promote"
    string status "pending|approved|rejected"
  }
```

---

## 13. Security model

| Actor | Can | Can't |
|---|---|---|
| Factory agent | edit the one repo through a 1-hour token, open a PR | touch AWS, see secrets, merge |
| Owner | approve and reject, promote, set secrets, roll back | none (single-user Poof) |
| Poof API (host role) | start the two CodeBuild projects, read and write the artifacts, send `release` to the projects host, add revisions to project functions with their own roles and move their traffic, write project secrets, read project parameters | create arbitrary AWS resources; it goes through the apply job |
| CodeBuild apply | run Poof's CDK on project stacks, pass the CloudFormation execution role, which can create roles only for project functions and only with the permissions boundary | manage other stacks; act on resources outside `poof-proj-*` |
| CodeBuild build | push to project repositories, add Lambda packages | read secrets, call other AWS APIs |
| An app on Lambda | read its own environment's secrets, write its own logs | read another app's secrets, call other AWS APIs |
| Projects host | pull project images, read project secrets and parameters, write backups | reach Poof's own database or secrets |
| Internet | reach CloudFront | reach the projects host directly (prefix list + origin header) |

---

## 14. Failure handling

| Failure | What happens | Recovery |
|---|---|---|
| A job fails (diff, deploy, build, release) | the stage is `failed` with the error and log tail; nothing after it runs | fix the cause, **Retry**, which reruns only that stage (its external ids are cleared) |
| Release fails before the switch | the old release keeps serving; a `failed` release row | Retry, or roll back |
| API restarts mid-run | jobs keep running in AWS; the next tick resumes from the stored ids | automatic (Proposal restarts its agent) |
| Proposal PR closed on GitHub | Merge fails | **Start over** (new run, new PR) |
| Owner rejects | the run is `rejected` and the PR closed | Start over |
| Merge to main with a broken build | a release run fails at Build; prod is untouched | push a fix (new release run) or Retry |
| Projects host reboots, or a container hangs | Docker restarts containers after a reboot; `heal.sh` restarts one that fails 3 health checks in a row | automatic |
| Projects host lost | hourly snapshots and nightly dumps | `docs/HOSTING.md`, Restore |
| Unpublish fails part-way | the stage is `failed`; the stages before it stay done (for example the stack is gone but the host data is still there) | fix the cause, **Retry** |
| Unpublished by mistake | the stack and images are gone; the final database dumps are in S3 for 30 days | publish again, then restore the dump (`docs/HOSTING.md`, Restore) |

---

## 15. Known limits

- **One API instance.** In-memory `busy` set and in-process agent. Fine for single-user Poof; durable workflows are the path past it (§4.3).
- **One shared projects host.** Projects compete for CPU and memory, bounded by per-container memory limits. Heavier projects would need their own host or Fargate.
- **Forward-only migrations.** A rollback across a schema change needs a manual restore.
- **The QA check is shallow:** a health path and a home page, until projects declare their own e2e suite.
- **The log check is the agent's own review**, on the first publish only. It can miss a failure, and code merged later isn't reviewed.
- **No cost estimate on approval** yet, only the exact resource diff.

---

## 16. Lessons from the form-filler pilot

| Date | What broke | Fix |
|---|---|---|
| 2026-12-26 | Preview: `poof.yaml` parsed as JSON. GitHub returns raw file reads with the `application/vnd.github.raw+json` media type | raw responses are kept as text, with a unit test (`isJsonBody`) |
| 2026-12-26 | After the failure, the main button stayed "Publish to AWS", and each click opened another proposal PR | after a failed run the page offers Retry first; "Start over" is secondary and asks to confirm |
| 2026-12-29 | Preview: `poof.yaml is invalid: name: … received undefined`. The repo had no poof.yaml, so the agent created one with only `deploy:`, and Preview checked it against the full manifest schema, which requires `name` | Preview reads only the `deploy:` section (`parseDeploySection`); the e2e fixture is now a deploy-only file |

The pilot continues; this table grows with it.

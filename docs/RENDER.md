# Hosting Poof on Render

Decision D32 (journal, 2026-12-24): **two Render web services + Render Postgres**, with the
API reached through the shell at `/api/*` so the session cookie stays first-party, and a
**least-privilege IAM user** (`poof-render-dev`, defined in CDK) for AWS.

Replace `<shell>` with the shell service's Render URL (e.g. `poof-shell.onrender.com`) and
`<api-internal>` with the API service's **Internal Address** (Render → poof-api → Connect →
Internal, e.g. `poof-api:10000`).

## 1. Render Postgres

Create a Postgres instance in the same Render region as the services. Copy its **Internal
Database URL**. (Free Postgres expires after 30 days, so use a paid plan for anything kept.)

## 2. API service (`poof-api`)

| Field | Value |
|---|---|
| Root Directory | *(empty: npm workspaces need the root lockfile)* |
| Build Command | `npm ci && npm run build -w @poof/manifest -w @poof/events -w @poof/api && npx -w @poof/api prisma migrate deploy` |
| Start Command | `node apps/api/dist/main.js` |
| Health Check Path | `/health` |
| Instance type | Starter or above: free instances sleep after 15 min idle, which stops PR polling and can cut off a running factory run |

Environment variables:

| Name | Value |
|---|---|
| `HOST` | `0.0.0.0` |
| `DATABASE_URL` | Render Postgres internal URL |
| `POOF_OWNER_GITHUB_LOGIN` | `EmilGo25` |
| `POOF_OWNER_GITHUB_ID` | your numeric GitHub user id (same value as in your local `apps/api/.env`) |
| `POOF_SETUP_ENABLED` | `false` (the GitHub App is created once, locally; the setup routes are public) |
| `SHELL_ORIGIN` | `https://<shell>` |
| `API_ORIGIN` | `https://<shell>/api` |
| `POOF_GITHUB_APP_FILE` | `/etc/secrets/github-app.json` |
| `AWS_REGION` | `eu-north-1` |
| `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` | access key of IAM user `poof-render-dev` (see §4) |
| `WORKER_MODE` | `agentcore` |
| `FACTORY_RUNTIME_ARN` | the `FactoryRuntimeArn` CDK output |
| `FACTORY_RUNTIME_QUALIFIER` | `live` |
| `POOF_STAGE` | `dev` |
| `CLAUDE_TOKEN_SECRET_ID` | `poof/dev/claude-oauth-token` |
| `BEDROCK_CHAT_MODEL_ID` | `eu.anthropic.claude-sonnet-4-6` |

Do **not** set `AWS_PROFILE` on Render.

Secret file (Render → Environment → Secret Files): name `github-app.json`, contents = your
local `~/.poof/github-app.json`. Copy it to the clipboard with `pbcopy < ~/.poof/github-app.json`
and paste it in Render; don't paste it anywhere else.

## 3. Shell service (`poof-shell`)

| Field | Value |
|---|---|
| Root Directory | *(empty)* |
| Build Command | `npm ci && npm run build -w @poof/manifest -w @poof/shell` |
| Start Command | `cd apps/shell && npx next start -p $PORT` |
| Health Check Path | `/` |

Environment variables (both are read at **build** time, so redeploy after changing them):

| Name | Value |
|---|---|
| `NEXT_PUBLIC_POOF_API` | `/api` |
| `POOF_API_INTERNAL_URL` | `http://<api-internal>` |

## 4. AWS access key (owner does this; never paste it into chat)

AWS console → IAM → Users → `poof-render-dev` → Security credentials → Create access key →
"Application running outside AWS". Put the two values straight into the API service's
environment on Render. Rotate it from the same page.

The user can only: manage `poof/dev/agents/*` secrets (and read/write the legacy Claude token
secret), invoke the `poof_factory_dev` runtime, and call Bedrock Claude for the status check.

## 5. GitHub App

GitHub → Settings → Developer settings → GitHub Apps → `poof-emilgo25` → **Callback URL**:
add `https://<shell>/api/auth/github/callback` (keep the localhost one for local dev).

## 6. Security checklist

- Turn on 2FA for your Render account (it holds the AWS key, the GitHub App key and the database).
- Rotate the `poof-render-dev` access key now and then (IAM → user → Security credentials).
- `POOF_SETUP_ENABLED=false` and `POOF_OWNER_GITHUB_ID` must be set (the API refuses to start without the id).
- Accepted risk (journal, 2026-12-24): the coding agent can read its own Claude token through Bash,
  and the worker has open internet access, so a prompt injection in a repo file could exfiltrate
  the token. Likewise, a malicious dependency's install script could reach the worker role's
  credentials through AgentCore's metadata endpoint and read Poof's agent secrets. Revoke the
  token on claude.ai and replace it in Connections if you suspect that.

## 7. After the first deploy

- Open `https://<shell>` and log in with GitHub.
- The Render database starts empty: register form-filler again and add the agent connection
  in Settings → Connections (or keep using the imported legacy token, which carries over
  automatically because the secret is in AWS).
- Project "up/down" status probes `localhost` ports, so on Render it shows projects as down.
  Projects still run on your machine until the hosted DeployTarget exists.

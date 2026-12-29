#!/usr/bin/env bash
# Renders /etc/poof from SSM Parameter Store + Secrets Manager using the instance role.
# Nothing secret is ever passed in user data or stored in the repo.
set -euo pipefail
source /etc/poof-host.conf            # STAGE, REGION
export AWS_REGION="$REGION"
OUT="${ENV_DIR:-/etc/poof}"
param() { aws ssm get-parameter --name "/poof/$STAGE/host/$1" --query Parameter.Value --output text; }
secret() { aws secretsmanager get-secret-value --secret-id "poof/$STAGE/host/$1" --query SecretString --output text; }

DOMAIN=$(param domain)
DB_PASSWORD=$(secret db-password)
ORIGIN_SECRET=$(secret origin-secret)
GITHUB_APP=$(secret github-app)
case "$GITHUB_APP" in *'"unset"'*) echo "[render-config] GitHub App secret not set yet (scripts/deploy-host.sh sets it)"; exit 1;; esac

umask 077
mkdir -p "$OUT"
cat > "$OUT/db.env" <<CONF
POSTGRES_USER=poof
POSTGRES_DB=poof
POSTGRES_PASSWORD=$DB_PASSWORD
CONF
cat > "$OUT/api.env" <<CONF
DATABASE_URL=postgresql://poof:$DB_PASSWORD@db:5432/poof
POOF_OWNER_GITHUB_LOGIN=$(param owner-login)
POOF_OWNER_GITHUB_ID=$(param owner-github-id)
SHELL_ORIGIN=https://$DOMAIN
API_ORIGIN=https://$DOMAIN/api
POOF_GITHUB_APP_FILE=/etc/poof/github-app.json
POOF_SETUP_ENABLED=false
POOF_STAGE=$STAGE
POOF_LOG_FORMAT=json
AWS_REGION=$REGION
WORKER_MODE=agentcore
FACTORY_RUNTIME_ARN=$(param factory-runtime-arn)
FACTORY_RUNTIME_QUALIFIER=live
CLAUDE_TOKEN_SECRET_ID=poof/$STAGE/claude-oauth-token
BEDROCK_CHAT_MODEL_ID=eu.anthropic.claude-sonnet-4-6
POOF_PUBLISH_ENABLED=$([ -n "$(aws ssm get-parameter --name "/poof-projects/$STAGE/platform/host-instance-id" --query Parameter.Value --output text 2>/dev/null)" ] && echo true || echo false)
CONF
printf '%s' "$GITHUB_APP" > "$OUT/github-app.json"
chown 1000:1000 "$OUT/github-app.json"   # the api container runs as uid 1000 (node)
sed "s/__ORIGIN_SECRET__/$ORIGIN_SECRET/" "$(dirname "$0")/Caddyfile.tmpl" > "$OUT/Caddyfile"
chmod 644 "$OUT/Caddyfile"
echo "[render-config] wrote $OUT for https://$DOMAIN"

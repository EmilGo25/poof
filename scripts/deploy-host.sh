#!/usr/bin/env bash
# Deploy Poof to its EC2 host (D34): infra (CDK), images (ECR), config (SSM/Secrets Manager),
# then tell the host to pull the new release. Safe to re-run; each run is a new release.
# Usage: scripts/deploy-host.sh [stage]   (default: dev)
#   SKIP_INFRA=1  skip `cdk deploy` (app-only release)
set -euo pipefail
STAGE="${1:-dev}"
REGION="eu-north-1"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
export PATH="$HOME/.local/bin:$PATH"
source "$ROOT/scripts/lib/aws.sh"   # aws(), cdk_profile, deploy_param(), pin_deploy_value()
PARAMS="/poof/$STAGE/host"

# Values that must survive across machines (CI has no local files): kept in SSM, mirrored into
# the gitignored files bin/poof.ts reads. Without them a deploy would drop the factory runtime
# or replace the host (and its database) with a newer AMI.
pin_deploy_value host-ami "$ROOT/infra/aws/.host-ami.$STAGE" \
  'aws ssm get-parameter --name /aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-arm64 --query Parameter.Value --output text'
pin_deploy_value factory-image-tag "$ROOT/infra/aws/.factory-image-tag.$STAGE" ''

if [ -z "${SKIP_INFRA:-}" ]; then
  # The CDK apps import shared names from the compiled @poof/manifest package.
  npm run build --silent -w @poof/manifest --prefix "$ROOT"
  echo "› cdk deploy PoofProjects-$STAGE PoofCore-$STAGE"
  (cd "$ROOT/infra/aws" && npx cdk deploy "PoofProjects-$STAGE" "PoofCore-$STAGE" $(cdk_profile) -c stage="$STAGE" \
    --require-approval never --outputs-file "$ROOT/infra/aws/outputs.$STAGE.json")
fi

REGISTRY="$(aws ssm get-parameter --name "$PARAMS/registry" --query Parameter.Value --output text)"
INSTANCE="$(aws ec2 describe-instances --filters "Name=tag:aws:cloudformation:stack-name,Values=PoofCore-$STAGE" \
  "Name=instance-state-name,Values=pending,running" --query 'Reservations[0].Instances[0].InstanceId' --output text)"
DOMAIN="$(aws ssm get-parameter --name "$PARAMS/domain" --query Parameter.Value --output text)"

# The root disk holds the database and must survive termination. Applied once by the owner (the
# deploy role isn't granted it: it's authorized against the volume, whose id CDK doesn't know, and
# it persists on the instance). CI only checks it, and warns without failing.
# The projects host (D37) holds project databases, so the same applies to it.
PROJECTS_INSTANCE="$(aws ec2 describe-instances --filters "Name=tag:aws:cloudformation:stack-name,Values=PoofProjects-$STAGE" \
  "Name=instance-state-name,Values=pending,running" --query 'Reservations[0].Instances[0].InstanceId' --output text)"
for host in "$INSTANCE" "$PROJECTS_INSTANCE"; do
  [ -n "$host" ] && [ "$host" != None ] || continue
  KEEP_DISK="$(aws ec2 describe-instances --instance-ids "$host" \
    --query 'Reservations[0].Instances[0].BlockDeviceMappings[?DeviceName==`/dev/xvda`].Ebs.DeleteOnTermination | [0]' --output text)"
  if [ "$KEEP_DISK" != "False" ]; then
    if [ -z "${CI:-}" ]; then
      aws ec2 modify-instance-attribute --instance-id "$host" \
        --block-device-mappings '[{"DeviceName":"/dev/xvda","Ebs":{"DeleteOnTermination":false}}]'
      echo "› $host disk now survives termination"
    else
      echo "::warning::The disk of $host is still deleted on termination. Run scripts/deploy-host.sh once from the owner's machine (or the command in docs/HOSTING.md)."
    fi
  fi
done

# Owner identity + GitHub App credentials: copied from the owner's machine when run there
# (CI skips this; the values are already in AWS). Nothing is printed.
ENV_FILE="$ROOT/apps/api/.env"
GITHUB_APP_FILE="${POOF_GITHUB_APP_FILE:-${POOF_HOME:-$HOME/.poof}/github-app.json}"
if [ -z "${CI:-}" ] && [ -f "$ENV_FILE" ] && [ -f "$GITHUB_APP_FILE" ]; then
  envval() { grep -E "^$1=" "$ENV_FILE" | tail -1 | cut -d= -f2- | tr -d '"'; }
  OWNER_LOGIN="$(envval POOF_OWNER_GITHUB_LOGIN)"; OWNER_ID="$(envval POOF_OWNER_GITHUB_ID)"
  [ -n "$OWNER_LOGIN" ] && [ -n "$OWNER_ID" ] || { echo "POOF_OWNER_GITHUB_LOGIN/ID missing in apps/api/.env"; exit 1; }
  aws ssm put-parameter --name "$PARAMS/owner-login" --type String --overwrite --value "$OWNER_LOGIN" >/dev/null
  aws ssm put-parameter --name "$PARAMS/owner-github-id" --type String --overwrite --value "$OWNER_ID" >/dev/null
  aws secretsmanager put-secret-value --secret-id "poof/$STAGE/host/github-app" --secret-string "file://$GITHUB_APP_FILE" >/dev/null
fi

# Images: one release tag for both, immutable in ECR.
RELEASE="$(git -C "$ROOT" rev-parse --short HEAD)-$(date -u +%Y%m%d%H%M%S)"
aws ecr get-login-password | docker login --username AWS --password-stdin "$REGISTRY" >/dev/null
for app in api shell; do
  IMAGE="$REGISTRY/poof-$app-$STAGE:$RELEASE"
  echo "› building $app ($RELEASE)"
  docker buildx build --platform linux/arm64 -f "$ROOT/apps/$app/Dockerfile" -t "$IMAGE" --push "$ROOT" --quiet \
    --build-arg POOF_COMMIT="$(git -C "$ROOT" rev-parse HEAD)" \
    ${BUILDX_CACHE:+--cache-from "type=gha,scope=$app" --cache-to "type=gha,mode=max,scope=$app"} >/dev/null
done
aws ssm put-parameter --name "$PARAMS/release" --type String --overwrite --value "$RELEASE" >/dev/null

echo "› waiting for $INSTANCE to register with Systems Manager"
for i in $(seq 1 60); do
  [ "$(aws ssm describe-instance-information --filters "Key=InstanceIds,Values=$INSTANCE" \
    --query 'length(InstanceInformationList)' --output text)" = "1" ] && break
  [ "$i" = 60 ] && { echo "instance never registered with SSM"; exit 1; }
  sleep 10
done
# First boot installs Docker etc.; wait for cloud-init before restarting the service.
echo "› rolling out release $RELEASE"
CMD="$(aws ssm send-command --instance-ids "$INSTANCE" --document-name AWS-RunShellScript \
  --comment "poof release $RELEASE" \
  --parameters 'commands=["cloud-init status --wait >/dev/null || true","systemctl restart poof.service; rc=$?; journalctl -u poof.service -n 25 --no-pager; exit $rc"]' \
  --timeout-seconds 900 --query Command.CommandId --output text)"
for i in $(seq 1 90); do
  STATUS="$(aws ssm get-command-invocation --command-id "$CMD" --instance-id "$INSTANCE" --query Status --output text 2>/dev/null || echo Pending)"
  case "$STATUS" in Success|Failed|Cancelled|TimedOut) break;; esac
  sleep 10
done
aws ssm get-command-invocation --command-id "$CMD" --instance-id "$INSTANCE" \
  --query '[StandardOutputContent,StandardErrorContent]' --output text | tail -30
[ "$STATUS" = "Success" ] || { echo "release $RELEASE failed on the host ($STATUS)"; exit 1; }

# Healthy is not enough: the old containers keep answering if the new release didn't start.
COMMIT="$(git -C "$ROOT" rev-parse HEAD)"
echo "› checking https://$DOMAIN runs $RELEASE"
for i in $(seq 1 30); do
  LIVE="$(curl -fsS "https://$DOMAIN/api/health" 2>/dev/null | python3 -c 'import json,sys;print(json.load(sys.stdin).get("commit") or "")' 2>/dev/null || true)"
  [ "$LIVE" = "$COMMIT" ] && { echo "✓ Poof $RELEASE is live at https://$DOMAIN"; exit 0; }
  sleep 10
done
echo "https://$DOMAIN/api/health doesn't report commit ${COMMIT:0:7} (it reports '${LIVE:0:7}'): the new release isn't serving"
exit 1

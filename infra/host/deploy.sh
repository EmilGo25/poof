#!/usr/bin/env bash
# Run by poof.service (boot and every deploy): render config, pull the current release, start.
set -euo pipefail
source /etc/poof-host.conf
export AWS_REGION="$REGION"
HERE="$(cd "$(dirname "$0")" && pwd)"
RELEASE=$(aws ssm get-parameter --name "/poof/$STAGE/host/release" --query Parameter.Value --output text 2>/dev/null || echo none)
if [ "$RELEASE" = "none" ]; then echo "[deploy] no release yet; run scripts/deploy-host.sh"; exit 0; fi
REGISTRY=$(aws ssm get-parameter --name "/poof/$STAGE/host/registry" --query Parameter.Value --output text)

"$HERE/render-config.sh"
aws ecr get-login-password | docker login --username AWS --password-stdin "${REGISTRY%%/*}" >/dev/null
API_IMAGE="$REGISTRY/poof-api-$STAGE:$RELEASE"
SHELL_IMAGE="$REGISTRY/poof-shell-$STAGE:$RELEASE"
docker pull -q "$API_IMAGE" && docker pull -q "$SHELL_IMAGE"
API_IMAGE="$API_IMAGE" SHELL_IMAGE="$SHELL_IMAGE" "$HERE/poof-up.sh"
docker image prune -af --filter "until=168h" >/dev/null || true
echo "[deploy] release $RELEASE is live"

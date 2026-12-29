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

# Self-healing: restart containers Docker marks unhealthy (checked every minute). Installed here,
# not in user data, so changing it never needs an instance restart.
cat > /etc/systemd/system/poof-heal.service <<UNIT
[Unit]
Description=Restart unhealthy Poof containers
[Service]
Type=oneshot
ExecStart=/bin/sh -c 'for c in \$(docker ps --filter health=unhealthy --filter name=poof- --format "{{.Names}}"); do echo "restarting unhealthy \$c"; docker restart \$c; done'
UNIT
cat > /etc/systemd/system/poof-heal.timer <<UNIT
[Unit]
Description=Check Poof container health every minute
[Timer]
OnBootSec=3min
OnUnitActiveSec=1min
[Install]
WantedBy=timers.target
UNIT
systemctl daemon-reload
systemctl enable --now poof-heal.timer
# Make room first: drop every image no container uses. The running release stays (its containers
# use it) until the new one replaces it; older releases can be pulled again from ECR for a rollback.
docker image prune -af >/dev/null || true
aws ecr get-login-password | docker login --username AWS --password-stdin "${REGISTRY%%/*}" >/dev/null
API_IMAGE="$REGISTRY/poof-api-$STAGE:$RELEASE"
SHELL_IMAGE="$REGISTRY/poof-shell-$STAGE:$RELEASE"
docker pull -q "$API_IMAGE" && docker pull -q "$SHELL_IMAGE"
API_IMAGE="$API_IMAGE" SHELL_IMAGE="$SHELL_IMAGE" LOG_GROUP="/poof/$STAGE/host" "$HERE/poof-up.sh"
docker image prune -af >/dev/null || true   # the release just replaced
echo "[deploy] release $RELEASE is live"

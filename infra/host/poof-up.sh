#!/usr/bin/env bash
# Starts (or updates) Poof's containers on the host: postgres, api, shell, caddy.
# Called by poof.service on boot and on every deploy. Idempotent.
#   API_IMAGE / SHELL_IMAGE  image refs to run (deploys change these)
#   ENV_DIR                  rendered config (api.env, db.env, Caddyfile, github-app.json)
#   DATA_DIR                 persistent data (postgres)
#   HTTP_PORT                port Caddy listens on (80 on the host)
#   LOG_GROUP                CloudWatch log group for container logs (needs AWS_REGION); unset: local files only
set -euo pipefail
: "${API_IMAGE:?}" "${SHELL_IMAGE:?}"
ENV_DIR="${ENV_DIR:-/etc/poof}"
DATA_DIR="${DATA_DIR:-/var/lib/poof}"
HTTP_PORT="${HTTP_PORT:-80}"
PG_IMAGE="postgres:17-alpine"
CADDY_IMAGE="caddy:2-alpine"
P="${NAME_PREFIX:-poof}"   # container/network name prefix (tests use another one)
NET="$P"

log() { echo "[poof-up] $*"; }
running() { [ "$(docker inspect -f '{{.State.Running}}' "$1" 2>/dev/null)" = "true" ]; }
# Compare image IDs, not names: a re-pushed or rebuilt tag must still trigger a restart.
container_image_id() { docker inspect -f '{{.Image}}' "$1" 2>/dev/null || true; }
image_id() { docker image inspect -f '{{.Id}}' "$1" 2>/dev/null || true; }
common=(--network "$NET" --restart unless-stopped)
# Logs go to CloudWatch so they outlive the container (D38). non-blocking: if CloudWatch is
# unreachable, containers still start and run, and log lines are dropped once the buffer is full.
# Docker keeps a local copy as well, so `docker logs` works either way.
LOG_DRIVER=json-file
[ -z "${LOG_GROUP:-}" ] || LOG_DRIVER=awslogs
logs_to() { # <stream> → sets log_opts
  if [ "$LOG_DRIVER" = awslogs ]; then
    log_opts=(--log-driver awslogs --log-opt "awslogs-region=$AWS_REGION" --log-opt "awslogs-group=$LOG_GROUP"
      --log-opt "awslogs-stream=$1" --log-opt mode=non-blocking --log-opt max-buffer-size=4m
      --log-opt cache-max-size=10m --log-opt cache-max-file=3)
  else
    log_opts=(--log-driver json-file --log-opt max-size=10m --log-opt max-file=3)
  fi
}
log_driver() { docker inspect -f '{{.HostConfig.LogConfig.Type}}' "$1" 2>/dev/null || true; }

docker network inspect "$NET" >/dev/null 2>&1 || docker network create "$NET" >/dev/null

# Health checks: a container that stops answering is marked unhealthy and poof-heal.timer
# restarts it (Docker itself only restarts containers that exit).
health=(--health-interval 30s --health-timeout 10s --health-retries 3 --health-start-period 60s)
node_probe() { echo "node -e \"fetch('http://localhost:$1').then(r=>process.exit(r.status<500?0:1)).catch(()=>process.exit(1))\""; }

# Postgres: long-lived, only (re)created when missing, stopped, or from before health checks
# or CloudWatch logs.
mkdir -p "$DATA_DIR/pg"
if ! running $P-postgres || [ "$(docker inspect -f '{{if .Config.Healthcheck}}yes{{end}}' $P-postgres 2>/dev/null)" != "yes" ] || [ "$(log_driver $P-postgres)" != "$LOG_DRIVER" ]; then
  log "starting postgres"
  docker stop -t 60 $P-postgres >/dev/null 2>&1 || true   # a clean shutdown, not a kill
  logs_to postgres
  docker rm -f $P-postgres >/dev/null 2>&1 || true
  docker run -d --name $P-postgres --network-alias db "${common[@]}" "${log_opts[@]}" "${health[@]}" \
    --health-cmd "pg_isready -U poof -d poof" \
    --env-file "$ENV_DIR/db.env" -v "$DATA_DIR/pg:/var/lib/postgresql/data" "$PG_IMAGE" >/dev/null
fi
for i in $(seq 1 60); do
  docker exec $P-postgres pg_isready -U poof -d poof >/dev/null 2>&1 && break
  [ "$i" = 60 ] && { log "postgres did not become ready"; exit 1; }
  sleep 1
done

# App containers: replaced when the image changes (or they aren't running).
replace() {
  local name=$1 image=$2; shift 2
  if running "$name" && [ "$(container_image_id "$name")" = "$(image_id "$image")" ] && [ "$(log_driver "$name")" = "$LOG_DRIVER" ]; then log "$name up to date"; return; fi
  log "starting $name ($image)"
  docker rm -f "$name" >/dev/null 2>&1 || true
  logs_to "${name#"$P-"}"
  docker run -d --name "$name" "${common[@]}" "${log_opts[@]}" "$@" "$image" >/dev/null
}
replace $P-api "$API_IMAGE" --network-alias api --env-file "$ENV_DIR/api.env" "${health[@]}" \
  --health-cmd "$(node_probe 4001/health)" \
  -v "$ENV_DIR/github-app.json:/etc/poof/github-app.json:ro"
replace $P-shell "$SHELL_IMAGE" --network-alias shell "${health[@]}" --health-cmd "$(node_probe 3000/)"
replace $P-caddy "$CADDY_IMAGE" -p "$HTTP_PORT:80" -v "$ENV_DIR/Caddyfile:/etc/caddy/Caddyfile:ro"
# Caddy re-reads its config on restart only.
docker restart $P-caddy >/dev/null

# Wait for the API to answer through the whole chain.
for i in $(seq 1 90); do
  docker exec $P-api node -e "fetch('http://localhost:4001/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" 2>/dev/null && { log "api healthy"; exit 0; }
  sleep 2
done
log "api did not become healthy"; docker logs --tail 50 $P-api; exit 1

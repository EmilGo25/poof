# Shared by the projects host scripts (D37). Sourced, not run.
# POOF_LOCAL=<dir> runs them against local files instead of AWS (see test/local-smoke.sh).
set -euo pipefail

POOF_LOCAL="${POOF_LOCAL:-}"
if [ -z "$POOF_LOCAL" ]; then
  # shellcheck disable=SC1091
  source /etc/poof-projects.conf
  export AWS_REGION="$REGION"
  ROOT=/var/lib/poof-projects
else
  STAGE="${STAGE:-local}"
  ROOT="$POOF_LOCAL/state"
fi
CADDY=poof-proj-caddy
CADDY_IMAGE=caddy:2-alpine
CADDY_PORT="${CADDY_PORT:-80}"
ROUTES="$ROOT/routes"
mkdir -p "$ROUTES" "$ROOT/caddy" "$ROOT/caddy-data"
chmod 700 "$ROOT"

log() { echo "› $*"; }
# Container logs go to CloudWatch so they outlive the container (D38). non-blocking: containers
# start and run even when CloudWatch is unreachable. `docker logs` still works (local copy).
LOG_DRIVER=awslogs; [ -z "$POOF_LOCAL" ] || LOG_DRIVER=json-file
logs_to() { # <stream> → sets log_opts
  if [ "$LOG_DRIVER" = awslogs ]; then
    log_opts=(--log-driver awslogs --log-opt "awslogs-region=$AWS_REGION" --log-opt "awslogs-group=/poof-projects/$STAGE/apps"
      --log-opt "awslogs-stream=$1" --log-opt mode=non-blocking --log-opt max-buffer-size=4m
      --log-opt cache-max-size=10m --log-opt cache-max-file=3)
  else
    log_opts=(--log-driver json-file --log-opt max-size=10m --log-opt max-file=3)
  fi
}
die() { echo "✗ $*" >&2; exit 1; }

# health_event <project> <env> <type> <message>: an error line in the <project>/<env>/health log
# stream, which Poof turns into an incident (D40). Best effort: healing matters more than telling.
health_event() {
  local line; line="$(jq -cn --arg t "$3" --arg m "$4" '{level: "error", errorType: $t, message: $m}')"
  if [ -n "$POOF_LOCAL" ]; then echo "$line" >> "$POOF_LOCAL/health-events"; return 0; fi
  local group="/poof-projects/$STAGE/apps" stream="$1/$2/health"
  aws logs create-log-stream --log-group-name "$group" --log-stream-name "$stream" 2>/dev/null || true
  aws logs put-log-events --log-group-name "$group" --log-stream-name "$stream" \
    --log-events "$(jq -cn --arg m "$line" --argjson ts "$(date +%s)000" '[{timestamp: $ts, message: $m}]')" >/dev/null \
    || log "couldn't report a health event for $1 $2"
}

# param <name under /poof-projects/<stage>/>
param() {
  if [ -n "$POOF_LOCAL" ]; then cat "$POOF_LOCAL/params/$1"
  else aws ssm get-parameter --name "/poof-projects/$STAGE/$1" --query Parameter.Value --output text; fi
}

# secret <name under poof-projects/<stage>/>
secret() {
  if [ -n "$POOF_LOCAL" ]; then cat "$POOF_LOCAL/secrets/$1"
  else aws secretsmanager get-secret-value --secret-id "poof-projects/$STAGE/$1" --query SecretString --output text; fi
}

# app_secret <project> <env> <NAME>: QA's own value if the owner set one (D41), else the shared one.
# Only "not found" (a stack from before D41) and "not set" fall back; any other error stops the
# release, so QA never gets the shared value by accident.
QA_SECRET_UNSET='poof:not-set'
app_secret() {
  if [ "$2" = qa ]; then
    local v err missing=ResourceNotFoundException; err="$(mktemp)"
    [ -z "$POOF_LOCAL" ] || missing='No such file'
    if v="$(secret "$1/qa/$3" 2>"$err")"; then
      rm -f "$err"
      if [ "$v" != "$QA_SECRET_UNSET" ]; then printf '%s\n' "$v"; return 0; fi
    elif grep -q "$missing" "$err"; then rm -f "$err"
    else cat "$err" >&2; rm -f "$err"; return 1; fi
  fi
  secret "$1/$3"
}

# upload <file> <key under the backups bucket>
upload() {
  if [ -n "$POOF_LOCAL" ]; then mkdir -p "$(dirname "$POOF_LOCAL/backups/$2")" && cp "$1" "$POOF_LOCAL/backups/$2"
  else aws s3 cp --quiet "$1" "s3://$(param platform/backups-bucket)/$2"; fi
}

valid_project() { [[ "$1" =~ ^[a-z0-9][a-z0-9-]{0,39}$ ]] || die "invalid project: $1"; }
valid_env() { [[ "$1" == qa || "$1" == prod ]] || die "invalid environment: $1"; }

# probe <container> <port> <path>: HTTP 2xx/3xx from inside Caddy, which is on every project network.
probe() { docker exec "$CADDY" wget -q -O /dev/null -T 5 "http://$1:$2$3" 2>/dev/null; }

# Caddyfile from the route files: one "<project>.<env> <container>:<port>" line each.
render_caddy() {
  {
    echo '{'
    echo '  auto_https off'
    # Error lines go to CloudWatch (D38): without the headers (the origin secret) and query strings.
    echo '  log {'
    echo '    format filter {'
    echo '      wrap json'
    echo '      fields {'
    echo '        request>headers delete'
    echo '        request>uri regexp \?.* ?*'
    echo '      }'
    echo '    }'
    echo '  }'
    echo '}'
    echo ':80 {'
    echo '  @noorigin not header X-Poof-Origin {$POOF_ORIGIN_SECRET}'
    echo '  respond @noorigin 403'
    echo '  map {header.X-Poof-Project} {poof_upstream} {'
    for f in "$ROUTES"/*; do [ -f "$f" ] && echo "    $(cat "$f")"; done
    echo '    default none'
    echo '  }'
    echo '  @unknown vars {poof_upstream} none'
    echo '  respond @unknown "unknown project" 404'
    echo '  reverse_proxy {poof_upstream} {'
    echo '    flush_interval -1'
    echo '  }'
    echo '}'
  } > "$ROOT/caddy/Caddyfile.next"
  mv "$ROOT/caddy/Caddyfile.next" "$ROOT/caddy/Caddyfile"
}

caddy_reload() { docker exec "$CADDY" caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null; }

# Caddy runs on its own network (a named network, so Docker's DNS resolves container names)
# and joins every project network. Project networks stay separate from each other.
EDGE=poof-proj-edge
ensure_caddy() {
  docker network inspect "$EDGE" >/dev/null 2>&1 || docker network create "$EDGE" >/dev/null
  # Also replaced once if it still logs locally from before D38.
  if [ "$(docker inspect -f '{{.State.Running}} {{.HostConfig.LogConfig.Type}}' "$CADDY" 2>/dev/null)" != "true $LOG_DRIVER" ]; then
    docker rm -f "$CADDY" >/dev/null 2>&1 || true
    umask 077
    printf 'POOF_ORIGIN_SECRET=%s\n' "$(secret platform/origin-secret)" > "$ROOT/caddy.env"
    render_caddy   # always: an older file would log the origin secret
    logs_to caddy
    log "starting Caddy"
    docker run -d --name "$CADDY" --restart unless-stopped --network "$EDGE" -p "$CADDY_PORT:80" \
      --env-file "$ROOT/caddy.env" --memory 128m \
      -v "$ROOT/caddy:/etc/caddy:ro" -v "$ROOT/caddy-data:/data" \
      "${log_opts[@]}" "$CADDY_IMAGE" >/dev/null
  fi
  for net in $(docker network ls --filter label=poof.project -q); do
    docker network connect "$net" "$CADDY" 2>/dev/null || true
  done
}

#!/usr/bin/env bash
# Unpublish one project from the host (D37): remove.sh <project>
# Removes both environments: the Caddy routes first (traffic stops), then every container,
# the project networks and the data directory (Postgres data included). Take the final backup
# before this (backup.sh <project>). Safe to run again: a missing piece is skipped.
# Reached as `poof-projects release <project> --remove`, because the host's command list is
# fixed in its user data (see release.sh).
source "$(dirname "$0")/lib.sh"
PROJECT="${1:?usage: remove.sh <project>}"
valid_project "$PROJECT"
exec 8>"$ROOT/.lock-$PROJECT-qa"; flock 8
exec 9>"$ROOT/.lock-$PROJECT-prod"; flock 9

routes=0
for env in qa prod; do
  if [ -f "$ROUTES/$PROJECT.$env" ]; then rm -f "$ROUTES/$PROJECT.$env"; routes=$((routes + 1)); fi
done
if [ "$(docker inspect -f '{{.State.Running}}' "$CADDY" 2>/dev/null)" = "true" ]; then
  render_caddy
  caddy_reload
fi
log "removed $routes route(s)"

n=0
for c in $(docker ps -aq --filter "label=poof.project=$PROJECT"); do docker rm -f "$c" >/dev/null; n=$((n + 1)); done
log "removed $n container(s)"

for env in qa prod; do
  net="proj-$PROJECT-$env"
  if docker network inspect "$net" >/dev/null 2>&1; then
    docker network disconnect -f "$net" "$CADDY" >/dev/null 2>&1 || true
    docker network rm "$net" >/dev/null
    log "removed network $net"
  fi
done

rm -rf "${ROOT:?}/projects/$PROJECT"
echo "REMOVED $PROJECT"
rm -f "$ROOT/.lock-$PROJECT-qa" "$ROOT/.lock-$PROJECT-prod"

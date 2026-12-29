#!/usr/bin/env bash
# backup.sh: daily, dump every prod Postgres to the backups bucket (kept 30 days by its lifecycle rule).
# backup.sh <project>: the final dump before unpublishing (D37), for each of the project's
# environments that has a database. Fails if a database container exists but isn't running,
# so an unpublish never deletes data it couldn't back up.
source "$(dirname "$0")/lib.sh"
stamp() { date -u +%Y%m%dT%H%M%SZ; }

if [ -n "${1:-}" ]; then
  PROJECT="$1"; valid_project "$PROJECT"
  n=0
  for env in qa prod; do
    db="proj-$PROJECT-$env-db"
    docker inspect "$db" >/dev/null 2>&1 || continue
    [ "$(docker inspect -f '{{.State.Running}}' "$db")" = "true" ] || die "$db exists but isn't running; start it before the final backup"
    tmp="$(mktemp)"
    docker exec "$db" pg_dump -U app -d app | gzip > "$tmp"
    key="postgres/$PROJECT/$env/final-$(stamp).sql.gz"
    upload "$tmp" "$key"
    rm -f "$tmp"
    log "backed up $PROJECT $env to $key"
    n=$((n + 1))
  done
  [ "$n" -gt 0 ] && echo "BACKED_UP $PROJECT $n" || echo "NO_DATABASE $PROJECT"
  exit 0
fi

for db in $(docker ps --filter label=poof.role=db --filter label=poof.env=prod --format '{{.Names}}'); do
  project="$(docker inspect -f '{{index .Config.Labels "poof.project"}}' "$db")"
  valid_project "$project"
  tmp="$(mktemp)"
  docker exec "$db" pg_dump -U app -d app | gzip > "$tmp"
  upload "$tmp" "postgres/$project/prod/daily-$(stamp).sql.gz"
  rm -f "$tmp"
  log "backed up $project"
done

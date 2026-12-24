#!/usr/bin/env bash
# Daily: dump every prod Postgres to the backups bucket (kept 30 days by its lifecycle rule).
source "$(dirname "$0")/lib.sh"
for db in $(docker ps --filter label=poof.role=db --filter label=poof.env=prod --format '{{.Names}}'); do
  project="$(docker inspect -f '{{index .Config.Labels "poof.project"}}' "$db")"
  valid_project "$project"
  tmp="$(mktemp)"
  docker exec "$db" pg_dump -U app -d app | gzip > "$tmp"
  upload "$tmp" "postgres/$project/prod/daily-$(date -u +%Y%m%dT%H%M%SZ).sql.gz"
  rm -f "$tmp"
  log "backed up $project"
done

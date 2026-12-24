#!/usr/bin/env bash
# Every minute: restart a project container after 3 failed health checks in a row, and make
# sure Caddy runs. Docker alone only restarts containers that exit.
source "$(dirname "$0")/lib.sh"
ensure_caddy
for route in "$ROUTES"/*; do
  [ -f "$route" ] || continue
  read -r site upstream < "$route"
  project="${site%.*}"; env="${site##*.}"; container="${upstream%:*}"; port="${upstream##*:}"
  DATA="$ROOT/projects/$project/$env"
  health="$(cat "$DATA/health" 2>/dev/null || echo /)"
  if probe "$container" "$port" "$health"; then echo 0 > "$DATA/heal-failures"; continue; fi
  n=$(( $(cat "$DATA/heal-failures" 2>/dev/null || echo 0) + 1 ))
  if [ "$n" -ge 3 ]; then
    log "$site failed $n health checks; restarting $container"
    docker restart "$container" >/dev/null || true
    n=0
  fi
  echo "$n" > "$DATA/heal-failures"
done

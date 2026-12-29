#!/usr/bin/env bash
# Every minute: restart a project container after 3 failed health checks in a row, and make
# sure Caddy runs. Docker alone only restarts containers that exit; those are reported here too.
source "$(dirname "$0")/lib.sh"
ensure_caddy
for route in "$ROUTES"/*; do
  [ -f "$route" ] || continue
  read -r site upstream < "$route"
  project="${site%.*}"; env="${site##*.}"; container="${upstream%:*}"; port="${upstream##*:}"
  DATA="$ROOT/projects/$project/$env"
  health="$(cat "$DATA/health" 2>/dev/null || echo /)"
  # Docker counts its own restarts of a container that exited; `docker restart` below isn't counted.
  exits="$(docker inspect -f '{{.RestartCount}}' "$container" 2>/dev/null || echo 0)"
  read -r seen_container seen 2>/dev/null < "$DATA/exits" || { seen_container=""; seen=0; }
  [ "$seen_container" = "$container" ] || seen=0
  if [ "$exits" -gt "$seen" ]; then
    health_event "$project" "$env" ContainerExited "The app's process exited in $env and was restarted"
  fi
  echo "$container $exits" > "$DATA/exits"
  if probe "$container" "$port" "$health"; then echo 0 > "$DATA/heal-failures"; continue; fi
  n=$(( $(cat "$DATA/heal-failures" 2>/dev/null || echo 0) + 1 ))
  if [ "$n" -ge 3 ]; then
    log "$site failed $n health checks; restarting $container"
    health_event "$project" "$env" HealthCheckFailed "$health didn't answer 3 times in a row in $env; the app was restarted"
    docker restart "$container" >/dev/null || true
    n=0
  fi
  echo "$n" > "$DATA/heal-failures"
done

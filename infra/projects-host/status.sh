#!/usr/bin/env bash
# One line per project environment: site, release, container, state. Read by Poof.
source "$(dirname "$0")/lib.sh"
for route in "$ROUTES"/*; do
  [ -f "$route" ] || continue
  read -r site upstream < "$route"
  project="${site%.*}"; env="${site##*.}"; container="${upstream%:*}"
  state="$(docker inspect -f '{{.State.Status}}' "$container" 2>/dev/null || echo missing)"
  echo "$site $(cat "$ROOT/projects/$project/$env/release" 2>/dev/null || echo none) $container $state"
done

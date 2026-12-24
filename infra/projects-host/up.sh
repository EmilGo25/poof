#!/usr/bin/env bash
# Boot and repair: Caddy running, on every project network, serving the current routes.
# Project containers restart on their own (--restart unless-stopped).
source "$(dirname "$0")/lib.sh"
ensure_caddy
render_caddy
caddy_reload
log "projects host up: $(ls "$ROUTES" | wc -l | tr -d ' ') route(s)"

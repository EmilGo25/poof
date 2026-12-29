#!/usr/bin/env bash
# Local smoke test of the projects host scripts, no AWS: runs them in a Linux container that
# drives this machine's Docker, against a throwaway project ("demo") with Postgres.
#   infra/projects-host/test/local-smoke.sh [workdir]
set -euo pipefail
HERE="$(cd "$(dirname "$0")/.." && pwd)"
W="${1:-$(mktemp -d)}"; W="$(cd "$W" && pwd -P)"
PORT=18080
cleanup() {
  docker rm -f $(docker ps -aq --filter label=poof.project=demo) poof-proj-caddy >/dev/null 2>&1 || true
  docker network rm proj-demo-qa proj-demo-prod poof-proj-edge >/dev/null 2>&1 || true
}
[ -n "${KEEP:-}" ] || trap cleanup EXIT
cleanup
rm -rf "$W/state" "$W/backups" "$W/health-events"

mkdir -p "$W/params/demo" "$W/params/platform" "$W/secrets/demo/qa" "$W/secrets/demo/prod" "$W/secrets/platform" "$W/app"
echo "origin-test-secret" > "$W/secrets/platform/origin-secret"
echo "s3cret-value" > "$W/secrets/demo/API_KEY"; rm -f "$W/secrets/demo/qa/API_KEY"
echo "other-shared" > "$W/secrets/demo/OTHER_KEY"; echo "poof:not-set" > "$W/secrets/demo/qa/OTHER_KEY"
echo "qa-db-pass" > "$W/secrets/demo/qa/db-password"
echo "prod-db-pass" > "$W/secrets/demo/prod/db-password"
cat > "$W/params/demo/spec" <<'JSON'
{"project":"demo","services":[{"name":"web","port":8080,"health":"/health","memory":128,"env":{"GREETING":"hi there"},"secrets":["API_KEY","OTHER_KEY"],"migrate":"test -n \"$DATABASE_URL\" && echo migrated"}],"postgres":{"version":17}}
JSON

# A tiny app: busybox httpd serving its version, and /health only when HEALTHY isn't "no".
for v in v1 v2 bad; do
  cat > "$W/app/Dockerfile" <<DOCKER
FROM busybox:1.37
RUN mkdir -p /www && echo "$v" > /www/index.html && ([ "$v" = bad ] || echo ok > /www/health)
CMD httpd -f -p "\$PORT" -h /www
DOCKER
  docker build -q -t "poof-proj-local-demo:$v" "$W/app" >/dev/null
done

run() {
  docker run --rm -v /var/run/docker.sock:/var/run/docker.sock -v "$W:$W" -v "$HERE:/scripts:ro" \
    -e POOF_LOCAL="$W" -e STAGE=local -e CADDY_PORT=$PORT poof-proj-test-runner "/scripts/$1" "${@:2}"
}
docker build -q -t poof-proj-test-runner - >/dev/null <<'DOCKER'
FROM docker:27-cli
RUN apk add --no-cache bash jq util-linux coreutils
DOCKER

get() { curl -s -o /dev/null -w '%{http_code}' -H "X-Poof-Origin: ${2-origin-test-secret}" -H "X-Poof-Project: $1" "http://localhost:$PORT/"; }
body() { curl -s -H 'X-Poof-Origin: origin-test-secret' -H "X-Poof-Project: $1" "http://localhost:$PORT/"; }
pass() { echo "PASS $*"; }
fail() { echo "FAIL $*"; exit 1; }

run up.sh
[ "$(get demo.qa)" = 404 ] && pass "unknown project → 404" || fail "unknown project: $(get demo.qa)"

run release.sh demo qa v1 | tail -1
[ "$(body demo.qa)" = v1 ] && pass "qa serves v1" || fail "qa body: $(body demo.qa)"
[ "$(get demo.qa wrong)" = 403 ] && pass "wrong origin secret → 403" || fail "wrong secret: $(get demo.qa wrong)"
[ "$(get demo.qa '')" = 403 ] && pass "no origin secret → 403" || fail "no secret"
envs="$(docker exec "$(docker ps -q --filter label=poof.project=demo --filter label=poof.role=app)" env)"
grep -q '^API_KEY=s3cret-value$' <<<"$envs" && grep -q '^GREETING=hi there$' <<<"$envs" && grep -q '^DATABASE_URL=postgresql://app:qa-db-pass@proj-demo-qa-db:5432/app$' <<<"$envs" \
  && pass "env, secret and DATABASE_URL reach the app" || fail "env: $envs"

grep -q '^OTHER_KEY=other-shared$' <<<"$envs" && pass "an unset QA secret uses the shared value" || fail "env: $envs"

echo "qa-only-value" > "$W/secrets/demo/qa/API_KEY"
run release.sh demo qa v2 | tail -1
grep -q '^API_KEY=qa-only-value$' "$W/state/projects/demo/qa/app.env" && pass "qa gets its own secret once set" || fail "qa API_KEY"
[ "$(body demo.qa)" = v2 ] && pass "qa serves v2" || fail "qa body after v2: $(body demo.qa)"
[ "$(docker ps -q --filter label=poof.project=demo --filter label=poof.env=qa --filter label=poof.role=app | wc -l | tr -d ' ')" = 1 ] \
  && pass "old container removed" || fail "old container left"

if run release.sh demo qa bad >/dev/null 2>&1; then fail "bad release succeeded"; else pass "unhealthy release refused"; fi
[ "$(body demo.qa)" = v2 ] && pass "qa still serves v2 after the failed release" || fail "after bad: $(body demo.qa)"

run release.sh demo prod v2 | tail -1
grep -q '^API_KEY=s3cret-value$' "$W/state/projects/demo/prod/app.env" && pass "prod keeps the shared secret" || fail "prod API_KEY"
[ "$(body demo.prod)" = v2 ] && pass "prod serves v2" || fail "prod: $(body demo.prod)"
ls "$W"/backups/postgres/demo/prod/pre-migrate-v2-*.sql.gz >/dev/null 2>&1 && pass "prod backed up before migrating" || fail "no pre-migrate backup"
[ "$(body demo.qa)" = v2 ] && pass "qa unaffected by prod" || fail "qa after prod"

docker network inspect proj-demo-qa -f '{{range .Containers}}{{.Name}} {{end}}' | grep -q proj-demo-prod && fail "prod is on the qa network" || pass "qa and prod networks are separate"

run backup.sh | tail -1
ls "$W"/backups/postgres/demo/prod/daily-*.sql.gz >/dev/null && pass "daily backup" || fail "daily backup"

app="$(docker ps --filter label=poof.project=demo --filter label=poof.env=qa --filter label=poof.role=app --format '{{.Names}}')"
docker exec "$app" rm /www/health
run heal.sh; run heal.sh; run heal.sh | tail -1
docker exec "$app" test -f /www/health 2>/dev/null && fail "unexpected" || true
[ "$(cat "$W/state/projects/demo/qa/heal-failures")" = 0 ] && pass "heal restarted after 3 failed checks" || fail "heal counter: $(cat "$W/state/projects/demo/qa/heal-failures")"

grep -q HealthCheckFailed "$W/health-events" && pass "failed health checks reported" || fail "no health event"
papp="$(docker ps --filter label=poof.project=demo --filter label=poof.env=prod --filter label=poof.role=app --format '{{.Names}}')"
run heal.sh; grep -q ContainerExited "$W/health-events" && fail "exit reported without one" || true
# A crash: kill the process from outside (`docker kill` would count as a manual stop).
docker run --rm --privileged --pid=host busybox:1.37 kill -9 "$(docker inspect -f '{{.State.Pid}}' "$papp")"
sleep 3; run heal.sh; run heal.sh
[ "$(grep -c ContainerExited "$W/health-events")" = 1 ] && pass "an exited app is reported once" || fail "exit events: $(cat "$W/health-events")"

docker restart poof-proj-caddy >/dev/null; sleep 2
[ "$(body demo.prod)" = v2 ] && pass "routes survive a Caddy restart" || fail "after caddy restart"

run status.sh

# --- unpublish: final backup, then remove everything of the project ---
run backup.sh demo | tail -1
ls "$W"/backups/postgres/demo/qa/final-*.sql.gz "$W"/backups/postgres/demo/prod/final-*.sql.gz >/dev/null \
  && pass "final backup of both databases" || fail "final backup"
run release.sh demo --remove | tail -1
[ "$(get demo.prod)" = 404 ] && [ "$(get demo.qa)" = 404 ] && pass "unpublished: both envs → 404" || fail "after remove: $(get demo.prod) $(get demo.qa)"
[ -z "$(docker ps -aq --filter label=poof.project=demo)" ] && pass "no demo containers left" || fail "containers left"
docker network inspect proj-demo-qa >/dev/null 2>&1 && fail "qa network left" || pass "networks removed"
[ ! -e "$W/state/projects/demo" ] && pass "data directory removed" || fail "data left"
run release.sh demo --remove | tail -1 | grep -q '^REMOVED demo$' && pass "remove is safe to run again" || fail "second remove"
run backup.sh demo | tail -1 | grep -q '^NO_DATABASE demo$' && pass "final backup with no database" || fail "backup after remove"
echo "ALL PASSED"

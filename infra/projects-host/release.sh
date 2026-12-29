#!/usr/bin/env bash
# Release one project environment (D37 §4.6): release.sh <project> <qa|prod> <image-tag>
#   1. config from the project's spec (SSM) and secrets (Secrets Manager) into an env file
#   2. Postgres for the environment, if the spec has it
#   3. migrations in a one-off container from the new image; before prod, a database backup
#   4. the new container starts beside the old one; once healthy, Caddy switches to it and
#      the old one is removed. Any failure before the switch leaves the old version serving.
# `release <project> --remove` unpublishes the project (remove.sh). The host's poof-projects
# command only accepts the names in its user data, which runs at first boot, so new host
# commands ride on an existing name instead of replacing the instance.
if [ "${2:-}" = "--remove" ]; then exec "$(dirname "$0")/remove.sh" "$1"; fi
source "$(dirname "$0")/lib.sh"
PROJECT="${1:?usage: release.sh <project> <qa|prod> <image-tag> | release.sh <project> --remove}"; ENV="${2:?}"; TAG="${3:?}"
valid_project "$PROJECT"; valid_env "$ENV"
[[ "$TAG" =~ ^[A-Za-z0-9._-]{1,128}$ ]] || die "invalid tag: $TAG"

exec 9>"$ROOT/.lock-$PROJECT-$ENV"; flock 9
NAME="proj-$PROJECT-$ENV"; NET="$NAME"; DB="$NAME-db"
DATA="$ROOT/projects/$PROJECT/$ENV"; mkdir -p "$DATA"; chmod 700 "$DATA"
labels=(--label "poof.project=$PROJECT" --label "poof.env=$ENV")

SPEC="$(param "$PROJECT/spec")"
q() { jq -r "$1" <<<"$SPEC"; }
PORT="$(q '.services[0].port')"; HEALTH="$(q '.services[0].health // "/"')"
MEM="$(q '.services[0].memory // 512')"; MIGRATE="$(q '.services[0].migrate // empty')"
PG="$(q '.postgres.version // empty')"
[[ "$PORT" =~ ^[0-9]+$ && "$MEM" =~ ^[0-9]+$ ]] || die "bad spec for $PROJECT"

if [ -n "$POOF_LOCAL" ]; then
  IMAGE="poof-proj-$STAGE-$PROJECT:$TAG"
else
  REGISTRY="$(param platform/registry)"
  IMAGE="$REGISTRY/poof-proj-$STAGE-$PROJECT:$TAG"
  aws ecr get-login-password | docker login --username AWS --password-stdin "$REGISTRY" >/dev/null
  log "pulling $IMAGE"
  docker pull -q "$IMAGE" >/dev/null
fi

docker network inspect "$NET" >/dev/null 2>&1 || docker network create "${labels[@]}" "$NET" >/dev/null
ensure_caddy

# --- env file (values never on a command line or in logs) ---
umask 077
ENVFILE="$DATA/app.env"
{
  echo "PORT=$PORT"; echo "POOF_ENV=$ENV"; echo "POOF_PROJECT=$PROJECT"; echo "POOF_RELEASE=$TAG"
  q '.services[0].env // {} | to_entries[] | "\(.key)=\(.value)"'
  for s in $(q '.services[0].secrets // [] | .[]'); do
    v="$(app_secret "$PROJECT" "$ENV" "$s")"
    [[ "$v" != *$'\n'* ]] || die "secret $s has a line break; env files can't hold it"
    echo "$s=$v"
  done
} > "$ENVFILE.next"

# --- Postgres ---
if [ -n "$PG" ]; then
  PGPASS="$(secret "$PROJECT/$ENV/db-password")"
  if [ "$(docker inspect -f '{{.State.Running}}' "$DB" 2>/dev/null)" != "true" ]; then
    docker rm -f "$DB" >/dev/null 2>&1 || true
    printf 'POSTGRES_USER=app\nPOSTGRES_DB=app\nPOSTGRES_PASSWORD=%s\n' "$PGPASS" > "$DATA/db.env"
    log "starting Postgres $PG"
    logs_to "$PROJECT/$ENV/db"
    docker run -d --name "$DB" "${labels[@]}" --label poof.role=db --network "$NET" --restart unless-stopped \
      --env-file "$DATA/db.env" --memory 256m -v "$DATA/pg:/var/lib/postgresql/data" \
      "${log_opts[@]}" "postgres:$PG-alpine" >/dev/null
  fi
  for _ in $(seq 60); do docker exec "$DB" pg_isready -q -U app -d app && break; sleep 2; done
  docker exec "$DB" pg_isready -q -U app -d app || die "Postgres didn't become ready"
  echo "DATABASE_URL=postgresql://app:$PGPASS@$DB:5432/app" >> "$ENVFILE.next"
fi
mv "$ENVFILE.next" "$ENVFILE"

# --- migrations ---
if [ -n "$MIGRATE" ]; then
  if [ "$ENV" = prod ] && [ -n "$PG" ]; then
    log "backing up the prod database before migrating"
    docker exec "$DB" pg_dump -U app -d app | gzip > "$DATA/pre-migrate.sql.gz"
    upload "$DATA/pre-migrate.sql.gz" "postgres/$PROJECT/prod/pre-migrate-$TAG-$(date -u +%Y%m%dT%H%M%SZ).sql.gz"
    rm -f "$DATA/pre-migrate.sql.gz"
  fi
  log "migrating: $MIGRATE"
  docker run --rm --name "$NAME-migrate" --network "$NET" --env-file "$ENVFILE" --memory "${MEM}m" \
    --entrypoint sh "$IMAGE" -c "$MIGRATE" || die "migration failed; the running version is unchanged"
fi

# --- new container beside the old one ---
NEW="$NAME-$(date +%s)"
log "starting $NEW"
logs_to "$PROJECT/$ENV/app"
docker run -d --name "$NEW" "${labels[@]}" --label poof.role=app --label "poof.release=$TAG" \
  --network "$NET" --env-file "$ENVFILE" --memory "${MEM}m" --restart unless-stopped \
  --cap-drop ALL --security-opt no-new-privileges \
  "${log_opts[@]}" "$IMAGE" >/dev/null

healthy=""
for _ in $(seq 40); do
  [ "$(docker inspect -f '{{.State.Running}}' "$NEW" 2>/dev/null)" = "true" ] || break
  if probe "$NEW" "$PORT" "$HEALTH"; then healthy=1; break; fi
  sleep 3
done
if [ -z "$healthy" ]; then
  echo "--- last log lines of $NEW ---"; docker logs --tail 50 "$NEW" 2>&1 || true
  docker rm -f "$NEW" >/dev/null
  die "$NEW didn't answer $HEALTH on port $PORT; the running version is unchanged"
fi

# --- switch traffic, then remove the old container ---
ROUTE="$ROUTES/$PROJECT.$ENV"
[ -f "$ROUTE" ] && cp "$ROUTE" "$DATA/route.prev"
echo "$PROJECT.$ENV $NEW:$PORT" > "$ROUTE"
render_caddy
if ! caddy_reload; then
  if [ -f "$DATA/route.prev" ]; then mv "$DATA/route.prev" "$ROUTE"; else rm -f "$ROUTE"; fi
  render_caddy; caddy_reload || true
  docker rm -f "$NEW" >/dev/null
  die "Caddy rejected the new route; the running version is unchanged"
fi
for old in $(docker ps -aq --filter "label=poof.project=$PROJECT" --filter "label=poof.env=$ENV" --filter label=poof.role=app); do
  [ "$(docker inspect -f '{{.Name}}' "$old")" = "/$NEW" ] || docker rm -f "$old" >/dev/null
done
echo "$TAG" > "$DATA/release"; echo "$HEALTH" > "$DATA/health"; echo 0 > "$DATA/heal-failures"
echo "RELEASED $PROJECT $ENV $TAG $NEW"

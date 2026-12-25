#!/usr/bin/env bash
# Restore drill (D37 step 3b): proves the backups can actually be restored. Run from the owner's
# machine (needs Docker and the `poof` AWS profile). Read-only for live data; it creates and then
# deletes one temporary EBS volume per host.
#
#   1. Database dumps: restores the newest S3 dump of Poof's database (and of each project's prod
#      database, if any) into a throwaway local Postgres, and compares row counts per table with
#      the live database. Only counts are printed; the dump is deleted afterwards.
#   2. Disk snapshots: for every host tagged poof:snapshots=hourly, makes a volume from its newest
#      snapshot, attaches it to that host, mounts it read-only, checks the Postgres data is there,
#      then unmounts, detaches and deletes it.
#
# Usage: scripts/restore-drill.sh [stage]      (default: dev)
#   SKIP_DB=1 / SKIP_SNAPSHOTS=1 to run one half.
set -euo pipefail
STAGE="${1:-dev}"
REGION="eu-north-1"
PROFILE="${AWS_PROFILE:-poof}"
aws() { command aws --profile "$PROFILE" --region "$REGION" "$@"; }

WORK="$(mktemp -d)"
PG="poof-drill-pg-$$"
DRILL_VOLUMES=()
FAILED=0
ok() { echo "  ✓ $*"; }
bad() { echo "  ✗ $*"; FAILED=1; }

cleanup() {
  docker rm -f "$PG" >/dev/null 2>&1 || true
  rm -rf "$WORK"
  for v in "${DRILL_VOLUMES[@]:-}"; do
    [ -n "$v" ] || continue
    aws ec2 detach-volume --volume-id "$v" >/dev/null 2>&1 || true
    aws ec2 wait volume-available --volume-ids "$v" 2>/dev/null || true
    aws ec2 delete-volume --volume-id "$v" >/dev/null 2>&1 && echo "  (deleted drill volume $v)" || echo "  ! couldn't delete drill volume $v: delete it by hand"
  done
}
trap cleanup EXIT

# Runs a shell script on an instance through SSM Run Command and prints its output.
on_host() {
  local instance=$1 script=$2 id status
  id="$(aws ssm send-command --instance-ids "$instance" --document-name AWS-RunShellScript \
    --comment "poof restore drill" --parameters "{\"commands\":[\"echo $(printf '%s' "$script" | base64 | tr -d '\n') | base64 -d | bash\"]}" \
    --query Command.CommandId --output text)"
  for _ in $(seq 1 60); do
    sleep 3
    status="$(aws ssm get-command-invocation --command-id "$id" --instance-id "$instance" --query Status --output text 2>/dev/null || echo Pending)"
    case "$status" in Pending|InProgress|Delayed) ;; *) break ;; esac
  done
  aws ssm get-command-invocation --command-id "$id" --instance-id "$instance" --query StandardOutputContent --output text
  [ "$status" = "Success" ] || { aws ssm get-command-invocation --command-id "$id" --instance-id "$instance" --query StandardErrorContent --output text >&2; return 1; }
}

# Exact row count of every table in the public schema: "table count" per line.
COUNTS_SQL="SELECT table_name, (xpath('/row/c/text()', query_to_xml(format('select count(*) as c from public.%I', table_name), false, true, '')))[1]::text FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY 1;"

restore_dump() { # restore_dump <s3 uri> <db name>  → prints counts
  local uri=$1 db=$2
  aws s3 cp --quiet "$uri" "$WORK/dump.sql.gz"
  docker exec "$PG" createdb -U postgres "$db"
  gunzip -c "$WORK/dump.sql.gz" | docker exec -i "$PG" psql -q -U postgres -d "$db" -v ON_ERROR_STOP=1 >/dev/null
  rm -f "$WORK/dump.sql.gz"
  docker exec "$PG" psql -U postgres -d "$db" -tA -F' ' -c "$COUNTS_SQL"
}

newest() { # newest <bucket> <prefix>  → key of the newest .sql.gz under prefix
  aws s3api list-objects-v2 --bucket "$1" --prefix "$2" --query 'sort_by(Contents,&LastModified)[-1].Key' --output text 2>/dev/null
}

if [ -z "${SKIP_DB:-}" ]; then
  echo "› Database dumps"
  docker run -d --rm --name "$PG" -e POSTGRES_PASSWORD=drill -e POSTGRES_HOST_AUTH_METHOD=trust postgres:17 >/dev/null
  for _ in $(seq 1 30); do docker exec "$PG" pg_isready -U postgres >/dev/null 2>&1 && break; sleep 1; done

  POOF_BUCKET="$(aws ssm get-parameter --name "/poof/$STAGE/host/backups-bucket" --query Parameter.Value --output text)"
  KEY="$(newest "$POOF_BUCKET" postgres/poof-)"
  if [ -z "$KEY" ] || [ "$KEY" = "None" ]; then
    bad "no dump of Poof's database in the backups bucket"
  else
    echo "  Poof database, dump $(basename "$KEY")"
    restored="$(restore_dump "s3://$POOF_BUCKET/$KEY" poof)" || { bad "the dump didn't restore"; restored=""; }
    HOST="$(aws ec2 describe-instances --filters "Name=tag:aws:cloudformation:stack-name,Values=PoofCore-$STAGE" \
      "Name=instance-state-name,Values=running" --query 'Reservations[0].Instances[0].InstanceId' --output text)"
    live="$(on_host "$HOST" "echo $(printf '%s' "$COUNTS_SQL" | base64 | tr -d '\n') | base64 -d | docker exec -i poof-postgres psql -U poof -d poof -tA -F' '")"
    printf '    %-22s %10s %10s\n' table restored live
    while read -r table count; do
      [ -n "$table" ] || continue
      r="$(printf '%s\n' "$restored" | awk -v t="$table" '$1==t{print $2}')"
      printf '    %-22s %10s %10s\n' "$table" "${r:-missing}" "$count"
      [ -n "$r" ] || bad "table $table is missing from the restored dump"
    done <<<"$live"
    [ -n "$restored" ] && ok "Poof's database restores (live counts can be higher: they include changes since the dump)"
  fi

  PROJECTS_BUCKET="$(aws ssm get-parameter --name "/poof-projects/$STAGE/platform/backups-bucket" --query Parameter.Value --output text 2>/dev/null || true)"
  if [ -n "$PROJECTS_BUCKET" ] && [ "$PROJECTS_BUCKET" != "None" ]; then
    projects="$(aws s3api list-objects-v2 --bucket "$PROJECTS_BUCKET" --prefix postgres/ --delimiter / --query 'CommonPrefixes[].Prefix' --output text 2>/dev/null || true)"
    for prefix in $projects; do
      [ "$prefix" = "None" ] && continue
      project="$(basename "$prefix")"
      KEY="$(newest "$PROJECTS_BUCKET" "${prefix}prod/")"
      [ -n "$KEY" ] && [ "$KEY" != "None" ] || continue
      if counts="$(restore_dump "s3://$PROJECTS_BUCKET/$KEY" "proj_${project//-/_}")"; then
        ok "project $project: $(basename "$KEY") restores ($(printf '%s\n' "$counts" | grep -c .) tables)"
      else
        bad "project $project: $(basename "$KEY") didn't restore"
      fi
    done
  fi
fi

if [ -z "${SKIP_SNAPSHOTS:-}" ]; then
  echo "› Disk snapshots"
  hosts="$(aws ec2 describe-instances --filters "Name=tag:poof:snapshots,Values=hourly" "Name=instance-state-name,Values=running" \
    --query 'Reservations[].Instances[].[InstanceId,Placement.AvailabilityZone,Tags[?Key==`aws:cloudformation:stack-name`]|[0].Value]' --output text)"
  [ -n "$hosts" ] || bad "no running host is tagged poof:snapshots=hourly"
  while read -r instance az stack; do
    [ -n "$instance" ] || continue
    root="$(aws ec2 describe-instances --instance-ids "$instance" --query 'Reservations[0].Instances[0].BlockDeviceMappings[0].Ebs.VolumeId' --output text)"
    snap="$(aws ec2 describe-snapshots --owner-ids self --filters "Name=volume-id,Values=$root" "Name=status,Values=completed" \
      --query 'sort_by(Snapshots,&StartTime)[-1].[SnapshotId,StartTime]' --output text)"
    if [ -z "$snap" ] || [ "$snap" = "None" ]; then bad "$stack: no completed snapshot yet"; continue; fi
    read -r snap_id snap_time <<<"$snap"
    echo "  $stack: snapshot taken $snap_time"
    vol="$(aws ec2 create-volume --snapshot-id "$snap_id" --availability-zone "$az" --volume-type gp3 \
      --tag-specifications 'ResourceType=volume,Tags=[{Key=poof:drill,Value=true},{Key=project,Value=poof}]' --query VolumeId --output text)"
    DRILL_VOLUMES+=("$vol")
    aws ec2 wait volume-available --volume-ids "$vol"
    aws ec2 attach-volume --volume-id "$vol" --instance-id "$instance" --device /dev/sdf >/dev/null
    aws ec2 wait volume-in-use --volume-ids "$vol"
    # Find the attached disk by its serial (the volume id), mount its largest partition read-only,
    # and look for the Postgres data directories.
    check="$(cat <<SH
set -eu
serial=$(echo "$vol" | tr -d -)
for i in \$(seq 1 30); do dev=\$(lsblk -dno NAME,SERIAL | awk -v s=\$serial '\$2==s{print "/dev/"\$1}'); [ -n "\$dev" ] && break; sleep 2; done
part=\$(lsblk -lnbo NAME,SIZE,TYPE "\$dev" | awk '\$3=="part"' | sort -k2 -n | tail -1 | awk '{print "/dev/"\$1}')
mkdir -p /mnt/poof-drill
mount -o ro,nouuid "\$part" /mnt/poof-drill 2>/dev/null || mount -o ro "\$part" /mnt/poof-drill
trap 'umount /mnt/poof-drill; rmdir /mnt/poof-drill' EXIT
# Postgres data directories: Poof's (/var/lib/poof/pg) and each project's (/var/lib/poof-projects/projects/<p>/<env>/pg).
find /mnt/poof-drill/var/lib/poof /mnt/poof-drill/var/lib/poof-projects -maxdepth 5 -type f -name PG_VERSION 2>/dev/null | while read -r f; do
  d=\$(dirname "\$f"); echo "database \${d#/mnt/poof-drill} (Postgres \$(cat "\$f"), \$(du -sh "\$d" | cut -f1))"
done
SH
)"
    if out="$(on_host "$instance" "$check")"; then
      echo "$out" | sed 's/^/    /'
      if echo "$out" | grep -q '^database '; then ok "$stack: snapshot mounts and has its database files"
      elif [ "$stack" = "PoofCore-$STAGE" ]; then bad "$stack: no Postgres data directory on the restored disk"
      else ok "$stack: snapshot mounts (no project databases yet)"; fi
    else
      bad "$stack: couldn't mount the restored disk"
    fi
    aws ec2 detach-volume --volume-id "$vol" >/dev/null
    aws ec2 wait volume-available --volume-ids "$vol"
  done <<<"$hosts"
fi

echo
if [ "$FAILED" = 0 ]; then echo "✓ restore drill passed"; else echo "✗ restore drill found problems (above)"; exit 1; fi

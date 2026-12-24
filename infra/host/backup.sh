#!/usr/bin/env bash
# Daily logical backup of Poof's database to S3 (bucket lifecycle keeps 30 days).
set -euo pipefail
source /etc/poof-host.conf
export AWS_REGION="$REGION"
BUCKET=$(aws ssm get-parameter --name "/poof/$STAGE/host/backups-bucket" --query Parameter.Value --output text)
KEY="postgres/poof-$(date -u +%Y-%m-%dT%H%MZ).sql.gz"
docker exec poof-postgres pg_dump -U poof -d poof --no-owner | gzip -9 | aws s3 cp - "s3://$BUCKET/$KEY" --sse AES256
echo "[backup] s3://$BUCKET/$KEY"

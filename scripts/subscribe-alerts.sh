#!/usr/bin/env bash
# Subscribe an email address to Poof's alarm topic (D36). The address goes straight to AWS SNS and
# is never stored in the repo. AWS emails a confirmation link; alerts start after you click it.
# Usage: scripts/subscribe-alerts.sh you@example.com [stage]
set -euo pipefail
EMAIL="${1:?usage: scripts/subscribe-alerts.sh <email> [stage]}"
STAGE="${2:-dev}"
REGION="eu-north-1"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
export PATH="$HOME/.local/bin:$PATH"
source "$ROOT/scripts/lib/aws.sh"
TOPIC="arn:aws:sns:$REGION:$POOF_AWS_ACCOUNT:poof-alerts-$STAGE"
aws sns subscribe --topic-arn "$TOPIC" --protocol email --notification-endpoint "$EMAIL" >/dev/null
echo "› subscribed; check that inbox for the AWS confirmation email and click the link"

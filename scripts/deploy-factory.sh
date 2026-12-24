#!/usr/bin/env bash
# Build the factory worker image (ARM64), push it to ECR, and point the AgentCore runtime at it.
# Usage: scripts/deploy-factory.sh [stage]   (default: dev)
set -euo pipefail
STAGE="${1:-dev}"
PROFILE="${AWS_PROFILE:-poof}"
REGION="eu-north-1"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
export PATH="$HOME/.local/bin:$PATH"

ACCOUNT="$(aws sts get-caller-identity --profile "$PROFILE" --query Account --output text)"
REPO="$ACCOUNT.dkr.ecr.$REGION.amazonaws.com/poof-factory-$STAGE"
# Tags are immutable in ECR, so every build gets a unique one.
TAG="$(git -C "$ROOT" rev-parse --short HEAD)-$(date -u +%Y%m%d%H%M%S)"

echo "› building $REPO:$TAG"
docker buildx build --platform linux/arm64 -f "$ROOT/agents/factory/Dockerfile" -t "$REPO:$TAG" --load "$ROOT"

echo "› pushing"
aws ecr get-login-password --profile "$PROFILE" --region "$REGION" \
  | docker login --username AWS --password-stdin "$ACCOUNT.dkr.ecr.$REGION.amazonaws.com" >/dev/null
docker push "$REPO:$TAG"

echo "$TAG" > "$ROOT/infra/aws/.factory-image-tag.$STAGE"
echo "› deploying PoofCore-$STAGE with factoryImageTag=$TAG"
cd "$ROOT/infra/aws"
npx cdk deploy "PoofCore-$STAGE" --profile "$PROFILE" -c stage="$STAGE" -c factoryImageTag="$TAG" --require-approval never \
  --outputs-file "$ROOT/infra/aws/outputs.$STAGE.json"

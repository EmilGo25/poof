#!/usr/bin/env bash
# Build the factory worker image (ARM64), push it to ECR, and point the AgentCore runtime at it.
# Usage: scripts/deploy-factory.sh [stage]   (default: dev)
set -euo pipefail
STAGE="${1:-dev}"
REGION="eu-north-1"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
export PATH="$HOME/.local/bin:$PATH"
source "$ROOT/scripts/lib/aws.sh"   # aws(), cdk_profile, deploy_param()

ACCOUNT="$(aws sts get-caller-identity --query Account --output text)"
REPO="$ACCOUNT.dkr.ecr.$REGION.amazonaws.com/poof-factory-$STAGE"
# Tags are immutable in ECR, so every build gets a unique one.
TAG="$(git -C "$ROOT" rev-parse --short HEAD)-$(date -u +%Y%m%d%H%M%S)"

echo "› building $REPO:$TAG"
docker buildx build --platform linux/arm64 -f "$ROOT/agents/factory/Dockerfile" -t "$REPO:$TAG" --load "$ROOT"

echo "› pushing"
aws ecr get-login-password \
  | docker login --username AWS --password-stdin "$ACCOUNT.dkr.ecr.$REGION.amazonaws.com" >/dev/null
docker push "$REPO:$TAG"

echo "$TAG" > "$ROOT/infra/aws/.factory-image-tag.$STAGE"
# Also in SSM, so deploys from any machine (CI) keep the runtime on this image.
deploy_param_put factory-image-tag "$TAG"
# SKIP_INFRA=1: only push (CI runs one `cdk deploy` afterwards, via deploy-host.sh).
[ -n "${SKIP_INFRA:-}" ] && { echo "› pushed $TAG (infra deploy skipped)"; exit 0; }
echo "› deploying PoofCore-$STAGE with factoryImageTag=$TAG"
npm run build --silent -w @poof/manifest --prefix "$ROOT"   # the CDK app imports its shared names
cd "$ROOT/infra/aws"
npx cdk deploy "PoofCore-$STAGE" $(cdk_profile) -c stage="$STAGE" -c factoryImageTag="$TAG" --require-approval never \
  --outputs-file "$ROOT/infra/aws/outputs.$STAGE.json"

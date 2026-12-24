# Shared by the deploy scripts. Expects STAGE and REGION.
# Locally: the `poof` AWS profile (override with AWS_PROFILE). In CI: the credentials GitHub's
# OIDC role put in the environment, so no profile.
if [ -n "${CI:-}" ]; then
  aws() { command aws --region "$REGION" "$@"; }
  cdk_profile() { :; }
else
  PROFILE="${AWS_PROFILE:-poof}"
  aws() { command aws --profile "$PROFILE" --region "$REGION" "$@"; }
  cdk_profile() { echo "--profile $PROFILE"; }
fi

deploy_param_get() {
  aws ssm get-parameter --name "/poof/$STAGE/deploy/$1" --query Parameter.Value --output text 2>/dev/null || true
}
deploy_param_put() {
  aws ssm put-parameter --name "/poof/$STAGE/deploy/$1" --type String --overwrite --value "$2" >/dev/null
}

# pin_deploy_value NAME FILE INIT_COMMAND
# SSM is the source of truth; the local file mirrors it. If SSM has nothing yet, seed it from the
# local file, else from INIT_COMMAND (if given). Fails rather than deploying without the value.
pin_deploy_value() {
  local name=$1 file=$2 init=$3 value
  value="$(deploy_param_get "$name")"
  if [ -z "$value" ] || [ "$value" = "None" ]; then
    if [ -s "$file" ]; then value="$(cat "$file")"
    elif [ -n "$init" ]; then value="$(eval "$init")"
    else echo "no $name in SSM (/poof/$STAGE/deploy/$name) or $file; run scripts/deploy-factory.sh first" >&2; exit 1
    fi
    deploy_param_put "$name" "$value"
    echo "› pinned $name=$value"
  fi
  printf '%s\n' "$value" > "$file"
}

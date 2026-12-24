# Troubleshooting: failures we actually hit

Each row is a real failure from hosting Poof. Find the symptom, confirm the cause with the check,
then apply the fix.

| Symptom | Cause | Check | Fix |
|---|---|---|---|
| CI: `Credentials could not be loaded… Could not load credentials from any providers` | The `AWS_DEPLOY_ROLE_ARN` secret is empty or missing | Repo → Settings → Secrets → Actions | Add the secret (exact ARN, one line) |
| CI: `Could not assume role with OIDC: The web identity token provided could not be validated` | Most often a wrong secret value (wrong account or role) | Re-enter the secret and re-run. STS checks the token signature **before** it looks at the role, so a forged-token probe can't tell a wrong role from a bad token | Paste the exact role ARN from the stack output |
| CI: `Not authorized to perform sts:AssumeRoleWithWebIdentity` | The trust policy's `sub` doesn't match the token | Repos created after 2026-07-15 send `repo:OWNER@OWNER_ID/REPO@REPO_ID:ref:…` | Trust the immutable subject exactly, with ids from the CI env |
| CI: `StackAccountRegionNotSpecified` from a `fromLookup` | The CDK CLI didn't resolve the account | See the next row; it's usually the same cause | Resolve the account explicitly (`POOF_AWS_ACCOUNT`) **and** fix the next row |
| CI: `Need to perform AWS calls for account …, but no credentials have been configured` | `cdk.json` has `"profile": "…"`, which doesn't exist on the runner, so the CLI ignores env credentials | `grep profile infra/aws/cdk.json`. Reproduce locally with `AWS_CONFIG_FILE` and `AWS_SHARED_CREDENTIALS_FILE` pointed at an empty file plus exported env credentials | Remove it from `cdk.json` and pass `--profile` locally |
| `cdk diff`: the instance "may be replaced" (BlockDeviceMappings) | Changing `DeleteOnTermination` in the instance's block-device mapping | Read the diff before every stateful deploy | Set it via `aws ec2 modify-instance-attribute` in the deploy script instead |
| CI: `UnauthorizedOperation … ec2:ModifyInstanceAttribute on resource …:volume/vol-…` after a successful `cdk deploy` | Changing `DeleteOnTermination` is authorized against the attached volume too, not only the instance | The denied ARN in the error is `volume/…` | Don't grant it to CI. Apply it once from the owner's machine, and have CI only check and warn |
| The run is "green", but the host still serves the old version | Only the test job was green, or the deploy failed after `cdk deploy` but before the release | Look at the **Deploy** job's last line, the release param and `docker ps` image tags | Fix the failing step; never treat a green test job as a deploy |
| Right after creating monitoring: site alarm in ALARM, scheduled Lambda has no logs | The schedule's first invocation failed while the invoke permission propagated, and missing data counts as breaching | `AWS/Events` `FailedInvocations` for the rule; the next run's Lambda log | Wait one or two periods; it clears on its own |
| `aws iam simulate-principal-policy` says SCP explicitDeny, but the real error differs | The simulation only evaluated the resource you passed (e.g. the instance, not the volume) | Compare with the ARN in the real error message | Trust the real error; simulate against the exact denied ARN |
| A deploy from CI would delete a runtime or replace the host | The image tag or AMI lived only in a gitignored local file | `bin/*.ts` reads a file that CI doesn't have | Keep the values in SSM (`/<app>/<stage>/deploy/*`) and mirror them to the file before `cdk deploy` |
| The container crashes: `ERR_MODULE_NOT_FOUND …/generated/prisma/internal/class.ts` | Prisma generated `.ts` import extensions because `tsconfig.json` wasn't present at generate time | `grep class. dist/generated/prisma/client.js` | Set `importFileExtension = "js"` in the generator block |
| The runner says "up to date" after a rebuild with the same tag | It compared image names, not IDs | — | Compare `docker inspect -f '{{.Image}}'` with the image ID |
| SSE / live updates drop after ~60 s behind CloudFront | The CloudFront origin read timeout on an idle stream | — | Send a heartbeat event every ~20 s, and use `flush_interval -1` in Caddy |
| GitHub sign-in: "The `redirect_uri` is not associated with this application" | The hosted callback URL isn't registered on the GitHub App | — | Add `https://<host>/api/auth/github/callback` to the app's callback URLs (keep localhost) |
| `cdk.context.json` contains the account id | Context-lookup keys include the account | `grep -c '[0-9]\{12\}' cdk.context.json` | Gitignore it; CI does the lookups through the CDK lookup role |
| zsh: `arn:aws:iam::$ACCT:role/...` turns into a broken ARN | In zsh, `$VAR:r` is a modifier (it strips an "extension") | — | Use `${ACCT}` inside strings |
| zsh: `$P` holding several flags is passed as one argument | zsh doesn't word-split unquoted variables | — | Use `export AWS_PROFILE=… AWS_REGION=…` or an array |
| Bedrock: `ThrottlingException: Too many tokens per day` | A daily token quota on a new account | — | Wait, and don't retry in a loop. Set `maxTokens` explicitly |

## Debugging order for a failed deploy

1. **Which job and step failed?** A green test job doesn't mean the deploy job passed.
2. **Read the exact error text.** Different texts mean different causes (see the table).
3. **Compare live AWS state with the code** (read-only): `get-role`, `get-open-id-connect-provider`,
   `describe-alarms`, SSM params.
4. **Reproduce locally under CI-like conditions:** environment credentials only, no profile files,
   `CI=true`.
5. **Fix in code, on a branch, through a PR.** Don't re-run an old commit after the fix: it deploys
   the old code and can revert the fix.

# Hosting Poof on AWS (D34)

Poof (shell + API + Postgres) runs on one EC2 instance in the project account, behind CloudFront.

```
browser ──HTTPS──▶ CloudFront (*.cloudfront.net)
                      │  adds X-Poof-Origin: <secret>
                      ▼  HTTP, CloudFront address ranges only
               EC2 t4g.small (Amazon Linux 2023, Docker)
               ├─ caddy   :80   403 unless the origin header matches
               ├─ shell   :3000 Next.js; proxies /api/* to the API
               ├─ api     :4001 NestJS; AWS via the instance role
               └─ postgres:5432 data on the instance's encrypted disk
```

- **No access keys.** The API uses the instance role: Poof's agent secrets, invoking the factory runtime, and the Bedrock check.
- **No SSH.** Use Session Manager: `aws ssm start-session --target <instance id from the HostInstanceId output>`.
- **Config** comes from SSM parameters under `/poof/<stage>/host/` and secrets under `poof/<stage>/host/`, rendered to `/etc/poof` at boot. None of it is in the repo or in user data.
- **Backups.** `pg_dump` runs daily at 03:15 UTC to the private backups bucket, kept for 30 days. The bucket is retained if the stack is deleted.
- **Updates.** dnf-automatic installs security updates. The AMI is pinned in `infra/aws/.host-ami.<stage>` (gitignored), so a new Amazon Linux image never replaces the instance.

## Deploy

Merging to `main` deploys automatically (GitHub Actions, D35). By hand, from the owner's machine:

```bash
scripts/deploy-host.sh            # infra + new release
SKIP_INFRA=1 scripts/deploy-host.sh   # new release only
```

The script:

1. Runs `cdk deploy`.
2. Copies the owner login and id (from `apps/api/.env`) and `~/.poof/github-app.json` into SSM and Secrets Manager.
3. Builds and pushes both images with one immutable release tag.
4. Tells the instance to roll out that release via SSM Run Command.
5. Checks `https://<domain>/api/health`.

The pinned AMI and the factory's current image tag live in SSM (`/poof/<stage>/deploy/`), so deploys from any machine keep the same server and runtime image.

### CI/CD setup (once)

1. Add the repo secret `AWS_DEPLOY_ROLE_ARN` = the `GithubDeployRoleArn` stack output.
2. Make `main` the default branch and protect it: require a pull request and the "Typecheck, lint, test" check.

On the instance, `poof.service` runs `poof-start`: it fetches the current script bundle (`infra/host/`), renders the config, pulls the release, and starts the containers.

## One-time GitHub App step

Add the hosted callback URL to the GitHub App: **Settings → Developer settings → GitHub Apps → (the Poof app) → Callback URL → Add**.

```
https://<HostUrl domain>/api/auth/github/callback
```

Keep the localhost callback so local development still works.

## Alarms and self-healing (D36)

Alerts go to the SNS topic `poof-alerts-<stage>`. Subscribe once: `scripts/subscribe-alerts.sh you@example.com`, then click the link in AWS's confirmation email.

| Alarm | Fires when | Automatic action |
|---|---|---|
| `poof-<stage>-site-down` | `/api/health` through CloudFront fails twice in a row (checked every 5 min), or the check stops reporting | — |
| `poof-<stage>-host-instance-check` | The OS stops responding for 3 minutes | Reboot |
| `poof-<stage>-host-system-check` | AWS hardware fails for 2 minutes | Recover onto healthy hardware (same disk, IP and ID) |
| `poof-<stage>-factory-{systemerrors,errors,throttles}` | The factory runtime reports any in 5 minutes | — |

You get a second email when an alarm returns to OK. On the host, Docker health checks mark a hung API, shell or Postgres unhealthy, and `poof-heal.timer` restarts it within a minute.

**Termination protection** is on, and the root disk survives termination. The disk setting is applied once from the owner's machine (`scripts/deploy-host.sh` does it when run locally, or `aws ec2 modify-instance-attribute --instance-id <id> --block-device-mappings '[{"DeviceName":"/dev/xvda","Ebs":{"DeleteOnTermination":false}}]'`). CI only checks it and warns. To really remove the host, first turn protection off (EC2 console → instance → Actions → Instance settings → Change termination protection), and delete the leftover volume afterwards.

## Operating

| Task | How |
|---|---|
| Logs | Session Manager, then `sudo docker logs --tail 100 poof-api` (or `poof-shell`, `poof-caddy`, `poof-postgres`) |
| Restart | `sudo systemctl restart poof` |
| Manual backup | `sudo /opt/poof/current/backup.sh` |
| Restore | `gunzip -c dump.sql.gz \| sudo docker exec -i poof-postgres psql -U poof -d poof` (into an empty database) |
| Rotate the origin secret | Rotate `poof/<stage>/host/origin-secret`, run `scripts/deploy-host.sh` (CloudFront and Caddy both pick it up) |

## Cost (eu-north-1, on-demand)

About $18 a month in total:

| Item | Monthly |
|---|---|
| t4g.small | $12.60 |
| Public IPv4 | $3.65 |
| 20 GB gp3 disk | ~$1.60 |
| CloudFront, S3, ECR, SSM | Within the free allowances at this volume |

## Limits

- One instance in one AZ, so there is no failover. If the instance is lost, redeploy and restore the latest backup.
- Factory runs still execute on AgentCore. Projects and their QA/prod environments still run on the owner's machine until a hosted DeployTarget exists.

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
| `poof-<stage>-api-errors` | Poof's API logs an error: a 5xx response, a crash, a failed run or a failed publish stage | — |
| `poof-<stage>-snapshot-failed` | A host snapshot fails | — |
| `poof-<stage>-snapshots-stalled` | No host snapshot completes in 3 hours (policy disabled or stuck) | — |

You get a second email when an alarm returns to OK. On the host, Docker health checks mark a hung API, shell or Postgres unhealthy, and `poof-heal.timer` restarts it within a minute.

**Termination protection** is on, and the root disk survives termination. The disk setting is applied once from the owner's machine (`scripts/deploy-host.sh` does it when run locally, or `aws ec2 modify-instance-attribute --instance-id <id> --block-device-mappings '[{"DeviceName":"/dev/xvda","Ebs":{"DeleteOnTermination":false}}]'`). CI only checks it and warns. To really remove the host, first turn protection off (EC2 console → instance → Actions → Instance settings → Change termination protection), and delete the leftover volume afterwards.

## Logs and errors (D38)

Container logs go to CloudWatch and are kept 30 days, across deploys.

| Log group | Streams |
|---|---|
| `/poof/<stage>/host` | `api`, `shell`, `caddy`, `postgres` |
| `/poof-projects/<stage>/apps` | `<project>/<env>/app`, `<project>/<env>/db`, `caddy` |

Start with the CloudWatch dashboard `poof-<stage>-errors`: the most frequent API errors, the latest ones, and lines from published projects that look like errors. The same ranking in Logs Insights, on `/poof/<stage>/host`:

```
filter service = "api" and level = "error"
| stats count(*) as times, min(@timestamp) as firstSeen, max(@timestamp) as lastSeen, latest(message) as example by errorType, route, stage, fingerprint
| sort times desc
| limit 20
```

To follow one request, filter on `requestId`, which the API also returns as the `X-Request-Id` header. Failed runs carry `runId` and `project`.

- Published projects log in their own format, and whatever they print is stored. An app that prints a secret puts it in CloudWatch.
- Project containers that were already running when D38 was deployed keep their logs on the host until they are next created: the app at its next release, the database only when its container is replaced.

## Operating

| Task | How |
|---|---|
| Logs | See [Logs and errors](#logs-and-errors-d38). On the host: Session Manager, then `sudo docker logs --tail 100 poof-api` (or `poof-shell`, `poof-caddy`, `poof-postgres`) |
| Restart | `sudo systemctl restart poof` |
| Manual backup | `sudo /opt/poof/current/backup.sh` |
| Restore | See [Restore](#restore) |
| Rotate the origin secret | Rotate `poof/<stage>/host/origin-secret`, run `scripts/deploy-host.sh` (CloudFront and Caddy both pick it up) |

## Restore

Two copies exist outside the servers:

| Copy | What | Frequency, kept | Data you can lose |
|---|---|---|---|
| EBS snapshots (Data Lifecycle Manager) | Each host's whole disk: databases, config, Caddy state | Hourly, 2 days | Up to 1 hour |
| `pg_dump` in S3 | Poof's database (`postgres/poof-*.sql.gz`, Poof's backups bucket) and each project's prod database (`postgres/<project>/prod/`, the projects backups bucket), plus a dump before every prod migration | Daily, 30 days | Up to 1 day |

**Restore drill:** `scripts/restore-drill.sh` restores the newest dumps into a throwaway local Postgres and compares row counts with live. It also mounts a volume made from each host's newest snapshot and checks the database files are there. Run it monthly and after changing backups.

**The disk failed or the data is bad (the instance still exists).** Put the newest good snapshot back as the root disk. The instance keeps its ID, IP and address, and restarts.
1. Pick the snapshot: EC2 console → Snapshots, filter by the host's root volume, choose one from before the problem.
2. EC2 console → the instance → Actions → Monitor and troubleshoot → Replace root volume → Restore from snapshot, or `aws ec2 create-replace-root-volume-task --instance-id <id> --snapshot-id <snap-id>`.
3. When the task completes, check `https://<CloudFront>/api/health`. For the projects host, check each project's addresses.

**The server is gone (terminated or unrecoverable).**
1. Get a new instance. Update the pinned AMI to force a replacement (`aws ssm put-parameter --name /poof/<stage>/deploy/host-ami --overwrite --type String --value <newest AL2023 arm64 AMI>`), then run `scripts/deploy-host.sh`. The new host starts with an empty database.
2. Copy the data back from the newest snapshot:
   - Create a volume from it in the new instance's Availability Zone and attach it as `/dev/sdf`.
   - In Session Manager, stop the stack (`sudo systemctl stop poof`, or `poof-projects` on the projects host), then mount the volume read-only (`sudo mount -o ro,nouuid /dev/nvme1n1p1 /mnt`; check the device with `lsblk`).
   - Copy the data: `sudo rsync -a --delete /mnt/var/lib/poof/pg/ /var/lib/poof/pg/`. On the projects host, copy `/var/lib/poof-projects/projects/` instead.
   - Unmount, start the stack again, then detach and delete the temporary volume.
3. With no usable snapshot, restore the newest dump into the empty database: `aws s3 cp s3://<backups>/postgres/<file>.sql.gz - | gunzip | sudo docker exec -i poof-postgres psql -U poof -d poof`.
4. Delete the old instance's leftover disk once the new host is verified.

**A bad migration.**
- A project's prod: the release step took a dump just before migrating (`postgres/<project>/prod/pre-migrate-*`). Roll back to the previous release on the Publish page, then restore that dump into an emptied database: `docker exec -i proj-<project>-prod-db psql -U app -d app` on the projects host.
- Poof itself: put back the root-disk snapshot from before the deploy (above), then deploy the previous release.

## Cost (eu-north-1, on-demand)

About $18 a month in total:

| Item | Monthly |
|---|---|
| t4g.small | $12.60 |
| Public IPv4 | $3.65 |
| 20 GB gp3 disk | ~$1.60 |
| Hourly snapshots of both hosts, kept 2 days | ~$1–2 (incremental; only changed blocks are stored) |
| CloudFront, S3, ECR, SSM | Within the free allowances at this volume |

## Limits

- One instance in one AZ, so there is no failover. If the instance is lost, redeploy and restore the latest backup.
- Factory runs still execute on AgentCore. Projects and their QA/prod environments still run on the owner's machine until a hosted DeployTarget exists.

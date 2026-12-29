"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import {
  ArrowLeft,
  CheckCircle2,
  Circle,
  CircleDashed,
  CircleSlash,
  ExternalLink,
  GitPullRequest,
  Hand,
  KeyRound,
  Loader2,
  PowerOff,
  RotateCcw,
  Rocket,
  TriangleAlert,
  XCircle,
} from "lucide-react";
import { GatedPage } from "@/components/gated-page";
import { PublishBadge } from "@/components/publish-badge";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  api,
  API_ORIGIN,
  type LogCheck,
  type PublishOverview,
  type PublishRun,
  type PublishRunState,
  type PublishStage,
  type Release,
} from "@/lib/api";

const ACTIVE: PublishRunState[] = ["running", "awaiting_approval", "awaiting_promotion", "awaiting_review", "waiting"];
const isActive = (r: PublishRun) => ACTIVE.includes(r.state);

const RUN_KIND = { publish: "Publish", release: "Release", rollback: "Rollback", unpublish: "Unpublish", fix: "Fix" } as const;

const RUN_STATE: Record<PublishRunState, { label: string; className: string }> = {
  running: { label: "Running", className: "bg-sky-500/15 text-sky-700 dark:text-sky-300" },
  waiting: { label: "Waiting for you", className: "bg-amber-500/15 text-amber-700 dark:text-amber-300" },
  awaiting_approval: { label: "Awaiting approval", className: "bg-amber-500/15 text-amber-700 dark:text-amber-300" },
  awaiting_promotion: { label: "Ready to promote", className: "bg-amber-500/15 text-amber-700 dark:text-amber-300" },
  awaiting_review: { label: "Awaiting review", className: "bg-amber-500/15 text-amber-700 dark:text-amber-300" },
  live: { label: "Live", className: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300" },
  failed: { label: "Failed", className: "bg-destructive/10 text-destructive" },
  rejected: { label: "Rejected", className: "bg-muted text-muted-foreground" },
};

function RunBadge({ state, kind }: { state: PublishRunState; kind?: PublishRun["kind"] }) {
  const s = RUN_STATE[state];
  // A finished unpublish isn't "live": the app is gone.
  // A fix also ends at its review when main moved or its PR was merged on GitHub.
  const label = kind === "unpublish" && state === "live" ? "Removed" : kind === "fix" && state === "rejected" ? "Not released" : s.label;
  const className = kind === "unpublish" && state === "live" ? "bg-muted text-muted-foreground" : s.className;
  return <Badge className={`border-transparent ${className}`}>{label}</Badge>;
}

/** Takes the whole app down and deletes its AWS resources, after typing the project's name. */
function UnpublishCard({
  slug,
  busy,
  blocked,
  cancels,
  onUnpublish,
}: {
  slug: string;
  busy: boolean;
  /** Why it can't run right now (a stage is running in AWS), or null. */
  blocked: string | null;
  /** The run waiting on you that unpublishing would cancel, if any. */
  cancels: string | null;
  onUnpublish: () => void;
}) {
  const [typed, setTyped] = useState("");
  return (
    <Card className="border-destructive/40">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <PowerOff className="size-4 text-destructive" /> Unpublish
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        <p className="text-muted-foreground">
          Takes QA and prod offline and deletes the app&apos;s AWS resources: both CloudFront addresses, the image repository
          with every release, the secrets, and the containers and data on the projects host. Databases are backed up to S3
          first and kept for 30 days. The project stays in Poof and can be published again; rollback to today&apos;s releases
          won&apos;t be possible.
        </p>
        {cancels && <p className="text-amber-700 dark:text-amber-300">This also cancels the {cancels} run that is waiting for you.</p>}
        {blocked && <p className="text-muted-foreground">{blocked}.</p>}
        <div className="flex flex-wrap items-center gap-2">
          <input
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            placeholder={`Type ${slug} to confirm`}
            aria-label={`Type ${slug} to confirm`}
            className="h-9 w-64 rounded-md border bg-transparent px-3 font-mono text-sm"
          />
          <Button variant="destructive" size="sm" disabled={busy || !!blocked || typed !== slug} onClick={onUnpublish}>
            <PowerOff /> Unpublish
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}

const when = (ts: string) =>
  new Date(ts).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });

function duration(s: PublishStage, now: number): string | null {
  if (!s.startedAt) return null;
  const ms = (s.endedAt ? Date.parse(s.endedAt) : now) - Date.parse(s.startedAt);
  const sec = Math.max(0, Math.round(ms / 1000));
  return sec < 60 ? `${sec}s` : `${Math.floor(sec / 60)}m ${sec % 60}s`;
}

function StageIcon({ status }: { status: PublishStage["status"] }) {
  switch (status) {
    case "passed":
      return <CheckCircle2 className="size-4 text-emerald-600" />;
    case "failed":
      return <XCircle className="size-4 text-destructive" />;
    case "running":
      return <Loader2 className="size-4 animate-spin text-sky-600" />;
    case "waiting":
      return <Hand className="size-4 text-amber-600" />;
    case "skipped":
      return <CircleSlash className="size-4 text-muted-foreground" />;
    default:
      return <CircleDashed className="size-4 text-muted-foreground/60" />;
  }
}

/** The stages in order; a stage with output expands to show it (CodeBuild log, cdk output, release output). */
function Pipeline({ run, now }: { run: PublishRun; now: number }) {
  return (
    <ol className="divide-y rounded-lg border">
      {run.stages.map((s) => {
        const meta = (
          <span className="ml-auto flex shrink-0 items-center gap-3 text-xs text-muted-foreground tabular-nums">
            {s.startedAt && <span>{new Date(s.startedAt).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })}</span>}
            {duration(s, now) && <span>{duration(s, now)}</span>}
          </span>
        );
        const head = (
          <div className="flex min-w-0 items-center gap-3">
            {s.key === "log_check" && run.logCheck?.warn ? <TriangleAlert className="size-4 text-amber-600" /> : <StageIcon status={s.status} />}
            <span className={`font-medium ${s.status === "pending" || s.status === "skipped" ? "text-muted-foreground" : ""}`}>
              {s.label}
            </span>
            {s.detail && <span className="truncate text-sm text-muted-foreground">{s.detail}</span>}
            {meta}
          </div>
        );
        return (
          <li key={s.key} className="px-4 py-2.5">
            {s.output ? (
              <details open={s.status === "failed"}>
                <summary className="cursor-pointer list-none [&::-webkit-details-marker]:hidden">{head}</summary>
                <pre className="mt-2 max-h-96 overflow-auto rounded-lg bg-muted p-3 text-xs whitespace-pre-wrap">{s.output}</pre>
              </details>
            ) : (
              head
            )}
          </li>
        );
      })}
    </ol>
  );
}

const LOG_STATUS = {
  missing: { label: "Not logged", className: "bg-amber-500/15 text-amber-700 dark:text-amber-300" },
  added: { label: "Added", className: "bg-sky-500/15 text-sky-700 dark:text-sky-300" },
  ok: { label: "Logged", className: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300" },
} as const;

/** Which critical and high failures the app logs. Informs the decision, never blocks it. */
function LogCheckSection({ check }: { check: LogCheck }) {
  return (
    <div>
      <h3 className="mb-1 flex items-center gap-1.5 font-medium">
        {check.warn && <TriangleAlert className="size-4 text-amber-600" />} Error logging
      </h3>
      <p className="mb-2 text-muted-foreground">
        {!check.reported
          ? "The agent didn't report on error logging, so failures in this app may not show up in the production logs."
          : check.warn
            ? "Some critical or high failures aren't logged. You can continue, but you won't see them in the production logs."
            : "The agent found every critical and high failure it reviewed to be logged."}
      </p>
      {check.items.length > 0 && (
        <ul className="max-h-72 divide-y overflow-auto rounded-lg border">
          {check.items.map((i, n) => (
            <li key={n} className="flex items-start gap-2 px-3 py-2">
              <span className="w-20 shrink-0">
                <Badge className={`border-transparent ${LOG_STATUS[i.status].className}`}>{LOG_STATUS[i.status].label}</Badge>
              </span>
              <span className="w-14 shrink-0 text-xs leading-5 text-muted-foreground">{i.severity}</span>
              <span className="min-w-0 break-words">{i.text}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function ApprovalPanel({ run, onDecide, busy }: { run: PublishRun; onDecide: (d: "approve" | "reject") => void; busy: boolean }) {
  const diff = run.stages.find((s) => s.key === "preview")?.output;
  return (
    <Card className="border-amber-500/40">
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Hand className="size-4 text-amber-600" /> Review and approve
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-4 text-sm">
        <p className="text-muted-foreground">
          Approving merges the proposal and creates or updates the project&apos;s AWS stack exactly as the diff below shows.
          Rejecting closes the PR.
        </p>
        {run.prUrl && (
          <a href={run.prUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1.5 font-medium underline underline-offset-4">
            <GitPullRequest className="size-4" /> Open the proposal PR <ExternalLink className="size-3.5" />
          </a>
        )}
        {run.logCheck && <LogCheckSection check={run.logCheck} />}
        {run.spec && (
          <div>
            <h3 className="mb-1 font-medium">Deploy spec</h3>
            <pre className="max-h-72 overflow-auto rounded-lg bg-muted p-3 text-xs">{JSON.stringify(run.spec, null, 2)}</pre>
          </div>
        )}
        <div>
          <h3 className="mb-1 font-medium">AWS changes (cdk diff)</h3>
          <pre className="max-h-96 overflow-auto rounded-lg bg-muted p-3 text-xs whitespace-pre-wrap">
            {diff || "No diff: nothing changes in AWS."}
          </pre>
        </div>
        <div className="flex gap-2">
          <Button disabled={busy} onClick={() => onDecide("approve")}>
            Approve
          </Button>
          <Button variant="outline" disabled={busy} onClick={() => onDecide("reject")}>
            Reject
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}

function PromotePanel({
  run,
  qaUrl,
  onDecide,
  busy,
}: {
  run: PublishRun;
  qaUrl: string | null;
  onDecide: (d: "approve" | "reject") => void;
  busy: boolean;
}) {
  const test = run.stages.find((s) => s.key === "test_qa");
  return (
    <Card className="border-amber-500/40">
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Rocket className="size-4 text-amber-600" /> QA is live: promote to prod?
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        {qaUrl && (
          <a href={qaUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1.5 font-medium underline underline-offset-4">
            Try QA <ExternalLink className="size-3.5" />
          </a>
        )}
        {test?.detail && (
          <p className="flex items-center gap-2 text-muted-foreground">
            <StageIcon status={test.status} /> QA check: {test.detail}
          </p>
        )}
        {run.logCheck?.warn && <LogCheckSection check={run.logCheck} />}
        {run.tag && <p className="text-muted-foreground">Image {run.tag}</p>}
        <div className="flex gap-2">
          <Button disabled={busy} onClick={() => onDecide("approve")}>
            Promote to prod
          </Button>
          <Button variant="outline" disabled={busy} onClick={() => onDecide("reject")}>
            Don&apos;t promote
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}

/** Write-only: values go to the API (then Secrets Manager) and are never shown again. */
function SecretsCard({ slug, secrets, onSaved }: { slug: string; secrets: PublishOverview["secrets"]; onSaved: () => void }) {
  const [values, setValues] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function save(name: string, env?: "qa") {
    const key = env ? `${env}/${name}` : name;
    setBusy(key);
    setError(null);
    try {
      await api(`/projects/${slug}/secrets/${name}`, { method: "PUT", body: JSON.stringify({ value: values[key], env }) });
      setValues((v) => ({ ...v, [key]: "" }));
      onSaved();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  const field = (name: string, isSet: boolean, env?: "qa") => {
    const key = env ? `${env}/${name}` : name;
    return (
      <>
        <input
          type="password"
          autoComplete="off"
          aria-label={env ? `${name}, QA only` : name}
          value={values[key] ?? ""}
          onChange={(e) => setValues((v) => ({ ...v, [key]: e.target.value }))}
          placeholder={isSet ? "Replace value" : "Value"}
          className="min-w-40 flex-1 rounded-md border bg-transparent px-2 py-1 text-sm outline-none focus:ring-2 focus:ring-ring/50"
        />
        <Button size="sm" variant="outline" disabled={!values[key] || busy !== null} onClick={() => save(name, env)}>
          {busy === key ? "Saving…" : "Save"}
        </Button>
      </>
    );
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <KeyRound className="size-4" /> Secrets
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        <p className="text-muted-foreground">
          Stored in AWS Secrets Manager. Poof never shows a value again; setting one replaces it. QA uses the same value as
          prod unless you give it its own. A new value is used from the next release.
        </p>
        {error && <p className="rounded-md bg-destructive/10 px-3 py-2 text-destructive">{error}</p>}
        <ul className="space-y-4">
          {secrets.map((s) => (
            <li key={s.name} className="space-y-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="w-48 truncate font-mono text-xs">{s.name}</span>
                {s.set ? (
                  <Badge variant="secondary">
                    <CheckCircle2 /> set {s.setAt && when(s.setAt)}
                  </Badge>
                ) : (
                  <Badge variant="outline">
                    <Circle /> missing
                  </Badge>
                )}
                {field(s.name, s.set)}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <span className="w-48 pl-4 text-xs text-muted-foreground">QA only</span>
                {s.qaAvailable ? (
                  <>
                    {s.qaSetAt ? (
                      <Badge variant="secondary">
                        <CheckCircle2 /> set {when(s.qaSetAt)}
                      </Badge>
                    ) : (
                      <Badge variant="outline">
                        <Circle /> same as prod
                      </Badge>
                    )}
                    {field(s.name, !!s.qaSetAt, "qa")}
                  </>
                ) : (
                  <span className="text-xs text-muted-foreground">Available after the app&apos;s next release.</span>
                )}
              </div>
            </li>
          ))}
        </ul>
      </CardContent>
    </Card>
  );
}

function LiveStatus({ overview }: { overview: PublishOverview }) {
  const { project, releases } = overview;
  const live = (env: "qa" | "prod") => releases.find((r) => r.env === env && r.status === "live");
  const rows: Array<{ env: "qa" | "prod"; url: string | null; release?: Release }> = [
    { env: "prod", url: project.prodUrl, release: live("prod") },
    { env: "qa", url: project.qaUrl, release: live("qa") },
  ];
  return (
    <Card>
      <CardHeader>
        <CardTitle>Environments</CardTitle>
      </CardHeader>
      <CardContent>
        <ul className="divide-y text-sm">
          {rows.map(({ env, url, release }) => (
            <li key={env} className="flex flex-wrap items-center gap-3 py-2">
              <span className="w-10 font-medium uppercase">{env}</span>
              {url ? (
                <a href={url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 truncate underline underline-offset-4">
                  {url.replace(/^https?:\/\//, "")} <ExternalLink className="size-3.5" />
                </a>
              ) : (
                <span className="text-muted-foreground">no address yet</span>
              )}
              <span className="ml-auto text-xs text-muted-foreground">
                {release ? (
                  <>
                    <span className="font-mono">{release.sha.slice(0, 7)}</span> · {when(release.createdAt)}
                  </>
                ) : (
                  "nothing released"
                )}
              </span>
            </li>
          ))}
        </ul>
      </CardContent>
    </Card>
  );
}

function History({
  overview,
  current,
  onRollback,
  busy,
  now,
}: {
  overview: PublishOverview;
  current: PublishRun | undefined;
  now: number;
  onRollback: (r: Release) => void;
  busy: boolean;
}) {
  const past = overview.runs.filter((r) => r.id !== current?.id);
  const canRollBack = !overview.runs.some(isActive);
  return (
    <Card>
      <CardHeader>
        <CardTitle>History</CardTitle>
      </CardHeader>
      <CardContent className="space-y-5 text-sm">
        {overview.releases.length > 0 && (
          <div>
            <h3 className="mb-1 font-medium">Releases</h3>
            <ul className="divide-y rounded-lg border">
              {overview.releases.map((r) => (
                <li key={r.id} className="flex items-center gap-3 px-3 py-2">
                  <span className="w-10 text-xs font-medium uppercase">{r.env}</span>
                  <span className="font-mono text-xs">{r.sha.slice(0, 7)}</span>
                  <span className="text-xs text-muted-foreground">
                    {when(r.createdAt)} · {r.runtime === "lambda" ? "Lambda" : "EC2"}
                  </span>
                  <span className="ml-auto flex items-center gap-2">
                    {r.status === "live" ? (
                      <Badge className="border-transparent bg-emerald-500/15 text-emerald-700 dark:text-emerald-300">live</Badge>
                    ) : r.status === "failed" ? (
                      <Badge variant="destructive">failed</Badge>
                    ) : overview.releases.some((l) => l.env === r.env && l.status === "live" && l.runtime !== r.runtime) ? (
                      <span className="text-xs text-muted-foreground">Built for {r.runtime === "lambda" ? "Lambda" : "EC2"}</span>
                    ) : (
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={busy || !canRollBack || !overview.enabled}
                        title={canRollBack ? `Release ${r.imageTag} to ${r.env} again` : "Wait for the current run to finish"}
                        onClick={() => onRollback(r)}
                      >
                        <RotateCcw /> Roll back
                      </Button>
                    )}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        )}
        <div>
          <h3 className="mb-1 font-medium">Runs</h3>
          {past.length === 0 ? (
            <p className="text-muted-foreground">No earlier runs.</p>
          ) : (
            <ul className="divide-y rounded-lg border">
              {past.map((r) => (
                <li key={r.id}>
                  <details>
                    <summary className="flex cursor-pointer list-none items-center gap-3 px-3 py-2 [&::-webkit-details-marker]:hidden">
                      <span className="font-medium">{RUN_KIND[r.kind]}</span>
                      <RunBadge state={r.state} kind={r.kind} />
                      <span className="truncate text-xs text-muted-foreground">{r.prompt}</span>
                      <span className="ml-auto shrink-0 text-xs text-muted-foreground">{when(r.createdAt)}</span>
                    </summary>
                    <div className="px-3 pb-3">
                      <Pipeline run={r} now={now} />
                    </div>
                  </details>
                </li>
              ))}
            </ul>
          )}
        </div>
      </CardContent>
    </Card>
  );
}

function Publish({ slug }: { slug: string }) {
  const [overview, setOverview] = useState<PublishOverview | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const load = useCallback(() => api<PublishOverview>(`/projects/${slug}/publish`).then(setOverview), [slug]);

  useEffect(() => {
    load().catch((e: Error) => setError(e.message));
  }, [load]);

  const current = overview?.runs.find(isActive) ?? overview?.runs[0];
  const activeId = current && isActive(current) ? current.id : null;

  // Live updates: the run's event stream says when a stage changes; a slow poll covers anything missed.
  useEffect(() => {
    if (!activeId) return;
    const source = new EventSource(`${API_ORIGIN}/runs/${activeId}/stream`, { withCredentials: true });
    const refresh = () => load().catch(() => undefined);
    source.addEventListener("status", refresh);
    source.addEventListener("error", refresh);
    const poll = setInterval(refresh, 10_000);
    const tick = setInterval(() => setNow(Date.now()), 1000);
    return () => {
      source.close();
      clearInterval(poll);
      clearInterval(tick);
    };
  }, [activeId, load]);

  async function act(fn: () => Promise<unknown>) {
    setBusy(true);
    setError(null);
    try {
      await fn();
      await load();
    } catch (e) {
      setError((e as Error).message);
      await load().catch(() => undefined);
    } finally {
      setBusy(false);
    }
  }

  if (!overview)
    return <main className="mx-auto w-full max-w-3xl flex-1 px-4 py-8 text-sm text-muted-foreground">{error ?? "Loading…"}</main>;

  const { project, access } = overview;
  const waitingAt = current?.stages.find((s) => s.status === "waiting")?.key;
  const canStart = overview.enabled && project.publishState === "unpublished" && !activeId;
  // After a failed publish run, Retry continues it on the same PR; a new run opens another PR.
  const lastPublish = overview.runs.find((r) => r.kind === "publish");
  const startOver = lastPublish?.state === "failed";
  const decide = (d: "approve" | "reject") => current && act(() => api(`/publish-runs/${current.id}/${d}`, { method: "POST" }));

  return (
    <main className="mx-auto w-full max-w-3xl flex-1 space-y-6 px-4 py-8 sm:px-6">
      <Link href={`/projects/${slug}`} className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
        <ArrowLeft className="size-4" /> {project.name}
      </Link>

      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2 text-2xl font-semibold tracking-tight">
            Publish <PublishBadge slug={slug} state={project.publishState} />
          </h1>
          <p className="font-mono text-sm text-muted-foreground">{project.repoPath}</p>
        </div>
        {canStart && (
          <Button
            variant={startOver ? "outline" : "default"}
            disabled={busy}
            title={startOver ? "Abandons the failed run and opens a new proposal PR" : undefined}
            onClick={() => {
              if (!startOver || window.confirm("Start a new publish run? It opens a new proposal PR; use Retry to continue the failed run instead."))
                void act(() => api(`/projects/${slug}/publish`, { method: "POST" }));
            }}
          >
            <Rocket /> {startOver ? "Start over" : "Publish to AWS"}
          </Button>
        )}
      </div>

      {!overview.enabled && (
        <p className="rounded-lg border border-dashed p-4 text-sm text-muted-foreground">
          Publishing is off on this Poof: the projects platform isn&apos;t deployed here.
        </p>
      )}

      {!access.installed && access.grantUrl && (
        <Card className="border-amber-500/40">
          <CardContent className="flex flex-wrap items-center gap-3 pt-6 text-sm">
            <Hand className="size-4 text-amber-600" />
            <span>The Poof GitHub App can&apos;t reach {project.repoPath} yet.</span>
            <a href={access.grantUrl} target="_blank" rel="noopener" className={buttonVariants({ size: "sm", variant: "outline" })}>
              Install on this repo <ExternalLink />
            </a>
          </CardContent>
        </Card>
      )}

      {error && <p className="rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive">{error}</p>}

      {current?.state === "awaiting_approval" && (
        <ApprovalPanel run={current} onDecide={decide} busy={busy || !overview.enabled} />
      )}
      {current?.state === "awaiting_promotion" && (
        <PromotePanel run={current} qaUrl={project.qaUrl} onDecide={decide} busy={busy || !overview.enabled} />
      )}

      {current && (
        <Card>
          <CardHeader>
            <CardTitle className="flex flex-wrap items-center gap-2">
              {RUN_KIND[current.kind]} <RunBadge state={current.state} kind={current.kind} />
              <span className="text-sm font-normal text-muted-foreground">{when(current.createdAt)}</span>
              {current.prUrl && (
                <a href={current.prUrl} target="_blank" rel="noreferrer" className="ml-auto inline-flex items-center gap-1 text-sm font-normal underline underline-offset-4">
                  <GitPullRequest className="size-3.5" /> PR
                </a>
              )}
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            <Pipeline run={current} now={now} />
            {current.incidentId && (
              <Link
                href={`/fixes/${current.incidentId}`}
                className={buttonVariants({ size: "sm", variant: current.state === "awaiting_review" ? "default" : "outline" })}
              >
                {current.state === "awaiting_review" ? "Review the fix" : "The error it fixes"}
              </Link>
            )}
            {current.state === "failed" && (
              <Button variant="outline" size="sm" disabled={busy || !overview.enabled} onClick={() => act(() => api(`/publish-runs/${current.id}/retry`, { method: "POST" }))}>
                <RotateCcw /> Retry the failed stage
              </Button>
            )}
          </CardContent>
        </Card>
      )}

      {!current && overview.enabled && (
        <p className="rounded-lg border border-dashed p-8 text-center text-sm text-muted-foreground">
          Not published yet. Publish asks the factory to make the repo deployable, shows you the AWS changes to approve, then
          releases to QA and, once you promote it, to prod.
        </p>
      )}

      {(overview.secrets.length > 0 || waitingAt === "secrets") && (
        <SecretsCard slug={slug} secrets={overview.secrets} onSaved={() => load().catch(() => undefined)} />
      )}

      {project.publishState !== "unpublished" && <LiveStatus overview={overview} />}

      {(overview.runs.length > 1 || overview.releases.length > 0) && (
        <History
          overview={overview}
          current={current}
          busy={busy}
          now={now}
          onRollback={(r) => {
            if (window.confirm(`Release ${r.sha.slice(0, 7)} to ${r.env} again?`))
              void act(() => api(`/projects/${slug}/rollback`, { method: "POST", body: JSON.stringify({ env: r.env, releaseId: r.id }) }));
          }}
        />
      )}

      {overview.enabled && overview.unpublish.deployed && current?.kind !== "unpublish" && (
        <UnpublishCard
          slug={slug}
          busy={busy}
          blocked={overview.unpublish.possible ? null : overview.unpublish.reason}
          cancels={activeId && current ? RUN_KIND[current.kind].toLowerCase() : null}
          onUnpublish={() => void act(() => api(`/projects/${slug}/unpublish`, { method: "POST", body: JSON.stringify({ confirm: slug }) }))}
        />
      )}
    </main>
  );
}

export function PublishPage() {
  const { slug } = useParams<{ slug: string }>();
  return <GatedPage>{() => <Publish slug={slug} />}</GatedPage>;
}

"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { ArrowLeft, Bandage, Check, CircleDashed, ExternalLink, Hand, Loader2, X } from "lucide-react";
import { Clips } from "@/components/clips";
import { GatedPage } from "@/components/gated-page";
import { PhaseBadge, when } from "@/components/phase-badge";
import { ProofResult } from "@/components/proof-result";
import { RunStateBadge } from "@/components/run-state-badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { api, type FixAttempt, type FixPipeline, type IncidentDetail, type IncidentPhase } from "@/lib/api";

const FIXABLE: IncidentPhase[] = ["new", "returned", "fix_failed", "release_failed"];

const NEXT: Record<IncidentPhase, string> = {
  new: "Claude Code can look for the cause and open a PR with a fix, once a test proves it. It also records a clip of the error. Nothing merges until you approve it.",
  returned: "The error was seen again after its fix reached prod. The next attempt gets the earlier ones as context.",
  fix_failed: "The last attempt ended without a merged fix. The next one gets its result as context.",
  release_failed: "The fix is merged but its release didn't reach prod. Retry the release on the Publish page, or start another fix.",
  stopped: "The fix stopped before it was merged; prod is unchanged. Retry the failed step, or reject the fix, which also puts the previous version back on QA.",
  testing: "The fix is proven. Poof is building it and releasing it to QA, without merging it. You review it once, after that.",
  fixing: "Claude Code is working on it.",
  review: "A fix is ready. Read the PR, then approve or reject it.",
  releasing: "The fix is approved and on its way.",
  promote: "The fix runs on QA. Check it there, then promote it to prod.",
  shipped: "The fix is live. Mark the error as resolved once you're satisfied; if it returns, it opens again.",
  resolved: "If this error returns, it opens again.",
  ignored: "Still counted, but left out of the list until you reopen it.",
};

const CHECKS = { none: "No CI checks", pending: "CI is running", success: "CI passed", failure: "CI failed" } as const;

const STAGE_ICON = {
  passed: <Check className="size-4 text-emerald-600" />,
  failed: <X className="size-4 text-destructive" />,
  running: <Loader2 className="size-4 animate-spin text-sky-600" />,
  waiting: <Hand className="size-4 text-amber-600" />,
  pending: <CircleDashed className="size-4 text-muted-foreground/50" />,
  skipped: <CircleDashed className="size-4 text-muted-foreground/50" />,
};

/** The fix's way to QA and prod, one line per step. */
function Stages({ pipeline }: { pipeline: FixPipeline }) {
  return (
    <ol className="space-y-1 text-sm">
      {pipeline.stages.map((s) => (
        <li key={s.key}>
          <div className="flex items-start gap-2">
            <span className="mt-0.5 shrink-0">{STAGE_ICON[s.status]}</span>
            <span className={s.status === "pending" ? "shrink-0 text-muted-foreground" : "shrink-0"}>{s.label}</span>
            {s.detail && <span className="min-w-0 break-words text-muted-foreground">{s.detail}</span>}
            <span className="sr-only">{s.status}</span>
          </div>
          {s.output && <pre className="mt-1 max-h-60 overflow-auto rounded-lg bg-muted p-3 text-xs">{s.output}</pre>}
        </li>
      ))}
    </ol>
  );
}

const step = "relative space-y-2 border-l pb-6 pl-6 last:pb-0 before:absolute before:top-1.5 before:-left-[5px] before:size-2.5 before:rounded-full before:bg-muted-foreground/60";

function Attempt({ a, n, slug }: { a: FixAttempt; n: number; slug: string }) {
  return (
    <li className={step}>
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span className="font-medium">Attempt {n}</span>
        <RunStateBadge state={a.state} />
        <span className="text-xs text-muted-foreground">
          {when(a.createdAt)}
          {a.costUsd != null && ` · $${a.costUsd.toFixed(2)} equiv.`}
        </span>
      </div>
      {(a.summary ?? a.error) && (
        <details className="text-sm" open={a.state === "awaiting_code_approval" || a.state === "in_qa"}>
          <summary className="cursor-pointer text-muted-foreground">{a.state === "failed" ? "What went wrong" : "Cause and fix"}</summary>
          <p className="mt-2 whitespace-pre-wrap">{a.summary ?? a.error}</p>
        </details>
      )}
      {a.proof && <ProofResult proof={a.proof} />}
      {a.noClip && <p className="text-xs break-words whitespace-pre-wrap text-muted-foreground">No clip: {a.noClip}</p>}
      {a.pipeline && <Stages pipeline={a.pipeline} />}
      <div className="flex flex-wrap items-center gap-4 text-sm">
        <Link href={`/runs/${a.id}`} className="underline underline-offset-4">
          Transcript and checks
        </Link>
        {a.prUrl && (
          <a href={a.prUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 underline underline-offset-4">
            PR #{a.prNumber} <ExternalLink className="size-3.5" />
          </a>
        )}
      </div>
      {a.mergedAt && (
        <p className="text-sm text-muted-foreground">
          Merged {when(a.mergedAt)}
          {a.release?.shippedAt && ` · on prod ${when(a.release.shippedAt)}`}
          {a.release && (
            <>
              {" · "}
              <Link href={`/projects/${slug}/publish`} className="underline underline-offset-4">
                Release
              </Link>
            </>
          )}
        </p>
      )}
    </li>
  );
}

function Detail({ id }: { id: string }) {
  const [incident, setIncident] = useState<IncidentDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => api<IncidentDetail>(`/incidents/${id}`).then(setIncident), [id]);

  useEffect(() => {
    load().catch((e: Error) => setError(e.message));
    const t = setInterval(() => load().catch(() => undefined), 5000);
    return () => clearInterval(t);
  }, [load]);

  async function act(path: string, body?: object) {
    setBusy(true);
    setError(null);
    try {
      setIncident(await api<IncidentDetail>(`/incidents/${id}/${path}`, { method: "POST", body: JSON.stringify(body ?? {}) }));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  /** Approve, reject or retry the run that takes the fix through QA to prod. */
  async function decide(runId: string, what: "approve" | "reject" | "retry") {
    setBusy(true);
    setError(null);
    try {
      await api(`/publish-runs/${runId}/${what}`, { method: "POST" });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      await load().catch(() => undefined);
      setBusy(false);
    }
  }

  if (!incident) return <main className="mx-auto w-full max-w-3xl flex-1 px-4 py-8 text-sm text-muted-foreground">{error ?? "Loading…"}</main>;

  const { phase, project, attempts } = incident;
  const latest = attempts[0];
  const filmed = attempts.find((a) => a.clips.length > 0);
  const closed = phase === "resolved" || phase === "ignored";
  const canFix = FIXABLE.includes(phase);
  // The run that takes the fix through QA. Without one, the PR and the promotion are approved separately.
  const pipeline = latest?.state === "in_qa" ? latest.pipeline : null;

  return (
    <main className="mx-auto w-full max-w-3xl flex-1 space-y-6 px-4 py-8 sm:px-6">
      <Link href="/fixes" className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
        <ArrowLeft className="size-4" /> Fixes
      </Link>

      <div className="space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <PhaseBadge phase={phase} />
          <Link href={`/projects/${project.slug}`} className="text-sm text-muted-foreground hover:text-foreground">
            {project.icon} {project.name} · {incident.env}
          </Link>
        </div>
        <h1 className="font-mono text-lg break-words">{incident.message}</h1>
      </div>

      <Card className={phase === "review" || phase === "promote" || phase === "stopped" ? "ring-2 ring-amber-500/40" : undefined}>
        <CardContent className="space-y-4">
          <p className="text-sm">
            {phase === "review" && pipeline
              ? "The fix runs on QA. Try it there and read the PR. Approving merges it and releases the same build to prod."
              : NEXT[phase]}
          </p>
          {phase === "review" && pipeline && latest && (
            <p className="flex flex-wrap items-center gap-4 text-sm">
              {project.qaUrl && (
                <a href={project.qaUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 underline underline-offset-4">
                  Open QA <ExternalLink className="size-3.5" />
                </a>
              )}
              {latest.prUrl && (
                <a href={`${latest.prUrl}/files`} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 underline underline-offset-4">
                  Read the change <ExternalLink className="size-3.5" />
                </a>
              )}
              <span className={latest.checksState === "failure" ? "text-destructive" : "text-muted-foreground"}>{CHECKS[latest.checksState]}</span>
            </p>
          )}
          {phase === "review" && latest?.hold && (
            <p className="text-sm text-muted-foreground">It needs two approvals, the merge and the promotion to prod, because {latest.hold}.</p>
          )}
          {error && <p className="text-sm text-destructive">{error}</p>}
          <div className="flex flex-wrap gap-2">
            {canFix && (
              <Button onClick={() => act("fix")} disabled={busy}>
                <Bandage /> {attempts.length ? "Try another fix" : "Fix this"}
              </Button>
            )}
            {phase === "fixing" && latest && (
              <Link href={`/runs/${latest.id}`} className={buttonVariants({ variant: "outline" })}>
                Watch it work
              </Link>
            )}
            {phase === "review" && pipeline && latest && (
              <Button onClick={() => decide(pipeline.runId, "approve")} disabled={busy || latest.checksState === "pending"}>
                {latest.checksState === "pending" ? "Waiting for CI…" : "Approve and release to prod"}
              </Button>
            )}
            {phase === "stopped" && pipeline && (
              <Button onClick={() => decide(pipeline.runId, "retry")} disabled={busy}>
                Retry the failed step
              </Button>
            )}
            {(phase === "review" || phase === "stopped") && pipeline && (
              <Button variant="outline" onClick={() => decide(pipeline.runId, "reject")} disabled={busy}>
                Reject
              </Button>
            )}
            {phase === "review" && !pipeline && latest && (
              <Link href={`/runs/${latest.id}`} className={buttonVariants()}>
                Review the fix
              </Link>
            )}
            {(phase === "promote" || phase === "release_failed" || phase === "releasing") && (
              <Link href={`/projects/${project.slug}/publish`} className={buttonVariants({ variant: phase === "promote" ? "default" : "outline" })}>
                {phase === "promote" ? "Check QA and promote" : "Open the release"}
              </Link>
            )}
            {(canFix || phase === "shipped") && (
              <Button variant={phase === "shipped" ? "default" : "outline"} onClick={() => act("status", { status: "resolved" })} disabled={busy}>
                Mark as resolved
              </Button>
            )}
            {canFix && (
              <Button variant="ghost" onClick={() => act("status", { status: "ignored" })} disabled={busy}>
                Ignore
              </Button>
            )}
            {closed && (
              <Button variant="outline" onClick={() => act("status", { status: "open" })} disabled={busy}>
                Reopen
              </Button>
            )}
          </div>
        </CardContent>
      </Card>

      {filmed && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">What it looks like</CardTitle>
          </CardHeader>
          <CardContent>
            <Clips key={filmed.id} runId={filmed.id} clips={filmed.clips} />
          </CardContent>
        </Card>
      )}

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Latest occurrence</CardTitle>
        </CardHeader>
        <CardContent className="space-y-2">
          <pre className="max-h-80 overflow-auto rounded-lg bg-muted p-3 text-xs">{incident.excerpt}</pre>
          <p className="text-xs text-muted-foreground">
            {when(incident.lastSeen)}
            {incident.liveSha && (
              <>
                {" "}
                on commit <span className="font-mono">{incident.liveSha.slice(0, 7)}</span>
              </>
            )}
            . Known credential formats and email addresses are removed.
          </p>
        </CardContent>
      </Card>

      <section className="space-y-4">
        <h2 className="text-sm font-medium text-muted-foreground">History</h2>
        <ol className="ml-1.5">
          <li className={step}>
            <p className="text-sm">
              <span className="font-medium">First seen</span> <span className="text-xs text-muted-foreground">{when(incident.firstSeen)}</span>
            </p>
            <p className="text-sm text-muted-foreground">
              {incident.count === 1 ? "Seen once" : `Seen ${incident.count} times, last ${when(incident.lastSeen)}`}
            </p>
          </li>
          {attempts.toReversed().map((a, i) => (
            <Attempt key={a.id} a={a} n={i + 1} slug={project.slug} />
          ))}
          {incident.resolvedAt && (
            <li className={step}>
              <p className="text-sm">
                <span className="font-medium">Resolved</span> <span className="text-xs text-muted-foreground">{when(incident.resolvedAt)}</span>
              </p>
            </li>
          )}
        </ol>
      </section>
    </main>
  );
}

export function IncidentView() {
  const { id } = useParams<{ id: string }>();
  return <GatedPage>{() => <Detail id={id} />}</GatedPage>;
}

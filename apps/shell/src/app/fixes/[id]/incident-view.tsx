"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { ArrowLeft, Bandage, ExternalLink } from "lucide-react";
import { Clips } from "@/components/clips";
import { GatedPage } from "@/components/gated-page";
import { PhaseBadge, when } from "@/components/phase-badge";
import { ProofResult } from "@/components/proof-result";
import { RunStateBadge } from "@/components/run-state-badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { api, type FixAttempt, type IncidentDetail, type IncidentPhase } from "@/lib/api";

const FIXABLE: IncidentPhase[] = ["new", "returned", "fix_failed", "release_failed"];

const NEXT: Record<IncidentPhase, string> = {
  new: "Claude Code can look for the cause and open a PR with a fix, once a test proves it. It also records a clip of the error. Nothing merges until you approve it.",
  returned: "The error was seen again after its fix reached prod. The next attempt gets the earlier ones as context.",
  fix_failed: "The last attempt ended without a merged fix. The next one gets its result as context.",
  release_failed: "The fix is merged but its release didn't reach prod. Retry the release on the Publish page, or start another fix.",
  fixing: "Claude Code is working on it.",
  review: "A fix is ready. Read the PR, then approve or reject it.",
  releasing: "The fix is merged and on its way to QA.",
  promote: "The fix runs on QA. Check it there, then promote it to prod.",
  shipped: "The fix is live. Mark the error as resolved once you're satisfied; if it returns, it opens again.",
  resolved: "If this error returns, it opens again.",
  ignored: "Still counted, but left out of the list until you reopen it.",
};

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
        <details className="text-sm" open={a.state === "awaiting_code_approval"}>
          <summary className="cursor-pointer text-muted-foreground">{a.state === "failed" ? "What went wrong" : "Cause and fix"}</summary>
          <p className="mt-2 whitespace-pre-wrap">{a.summary ?? a.error}</p>
        </details>
      )}
      {a.proof && <ProofResult proof={a.proof} />}
      {a.noClip && <p className="text-xs break-words whitespace-pre-wrap text-muted-foreground">No clip: {a.noClip}</p>}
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

  if (!incident) return <main className="mx-auto w-full max-w-3xl flex-1 px-4 py-8 text-sm text-muted-foreground">{error ?? "Loading…"}</main>;

  const { phase, project, attempts } = incident;
  const latest = attempts[0];
  const filmed = attempts.find((a) => a.clips.length > 0);
  const closed = phase === "resolved" || phase === "ignored";
  const canFix = FIXABLE.includes(phase);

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

      <Card className={phase === "review" || phase === "promote" ? "ring-2 ring-amber-500/40" : undefined}>
        <CardContent className="space-y-4">
          <p className="text-sm">{NEXT[phase]}</p>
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
            {phase === "review" && latest && (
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

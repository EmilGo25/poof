"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowLeft, CheckCircle2, CircleAlert, ExternalLink, GitPullRequest, KeyRound, Terminal, Wrench, XCircle } from "lucide-react";
import { ProofResult } from "@/components/proof-result";
import { Clips } from "@/components/clips";
import { GatedPage } from "@/components/gated-page";
import { isActive, RunStateBadge } from "@/components/run-state-badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { Card, CardContent, CardFooter, CardHeader, CardTitle } from "@/components/ui/card";
import { api, API_ORIGIN, type Run, type RunEvent } from "@/lib/api";

const time = (ts: string) => new Date(ts).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" });

function EventRow({ e }: { e: RunEvent }) {
  const meta = <span className="w-16 shrink-0 font-mono text-[11px] text-muted-foreground tabular-nums">{time(e.ts)}</span>;
  switch (e.type) {
    case "status":
      return (
        <li className="flex gap-3 text-sm">
          {meta}
          <span className="text-muted-foreground">
            <span className="font-medium text-foreground">{e.step}</span>
            {e.detail && <> · {e.detail}</>}
          </span>
        </li>
      );
    case "message":
      return (
        <li className="flex gap-3 text-sm">
          {meta}
          <p className="whitespace-pre-wrap">{e.text}</p>
        </li>
      );
    case "action":
      return (
        <li className="flex gap-3 text-sm">
          {meta}
          <span className="flex min-w-0 items-center gap-2 text-muted-foreground">
            <Wrench className="size-3.5 shrink-0" />
            <span className="font-medium">{e.tool}</span>
            <span className="truncate font-mono text-xs">{e.summary}</span>
          </span>
        </li>
      );
    case "verify":
      return (
        <li className="flex gap-3 text-sm">
          {meta}
          <details className="min-w-0 flex-1">
            <summary className="flex cursor-pointer items-center gap-2">
              {e.ok ? <CheckCircle2 className="size-4 text-emerald-600" /> : <XCircle className="size-4 text-destructive" />}
              <Terminal className="size-3.5 text-muted-foreground" />
              <span className="font-mono text-xs">{e.command}</span>
              <span className="text-xs text-muted-foreground">attempt {e.attempt}</span>
            </summary>
            <pre className="mt-2 max-h-80 overflow-auto rounded-lg bg-muted p-3 text-xs">{e.output || "(no output)"}</pre>
          </details>
        </li>
      );
    case "proof":
      return (
        <li className="flex gap-3 text-sm">
          {meta}
          <ProofResult proof={e} />
        </li>
      );
    case "clip":
    case "no_clip":
      return (
        <li className="flex gap-3 text-sm">
          {meta}
          <span className="min-w-0 break-words whitespace-pre-wrap text-muted-foreground">
            {e.type === "no_clip"
              ? `No clip: ${e.reason}`
              : `Recorded ${e.version === "old" ? "the error on the old code" : "the same steps with the fix"}${e.problems.length ? `: ${e.problems.join(" · ")}` : ""}`}
          </span>
        </li>
      );
    case "phase_result":
      return (
        <li className="flex gap-3 text-sm">
          {meta}
          <span className="font-medium">
            {e.outcome === "pr_opened" ? `PR #${e.pr?.number} opened` : e.outcome === "no_changes" ? "No changes" : e.outcome === "check_ok" ? "Check passed" : "Phase failed"}
            {e.filesChanged && <span className="font-normal text-muted-foreground"> · {e.filesChanged.length} file(s)</span>}
            {e.durationMs !== undefined && <span className="font-normal text-muted-foreground"> · {Math.round(e.durationMs / 1000)}s</span>}
          </span>
        </li>
      );
    case "auth":
      return (
        <li className="flex gap-3 text-sm">
          {meta}
          <span className={`flex items-center gap-2 ${e.subscription ? "text-muted-foreground" : "text-destructive"}`}>
            <KeyRound className="size-3.5 shrink-0" />
            {e.detail}
          </span>
        </li>
      );
    case "error":
      return (
        <li className="flex gap-3 text-sm">
          {meta}
          <span className="flex items-start gap-2 text-destructive">
            <CircleAlert className="mt-0.5 size-4 shrink-0" />
            <span className="whitespace-pre-wrap">{e.message}</span>
          </span>
        </li>
      );
  }
}

function RunDetail({ id }: { id: string }) {
  const [run, setRun] = useState<Run | null>(null);
  const [events, setEvents] = useState<RunEvent[]>([]);
  const [busy, setBusy] = useState<"approve" | "reject" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const bottom = useRef<HTMLDivElement>(null);

  const load = useCallback(() => api<Run>(`/runs/${id}`).then(setRun), [id]);

  useEffect(() => {
    load().catch((e: Error) => setError(e.message));
    const source = new EventSource(`${API_ORIGIN}/runs/${id}/stream`, { withCredentials: true });
    const seen = new Set<string>();
    const onEvent = (m: MessageEvent<string>) => {
      if (seen.has(m.lastEventId)) return;
      seen.add(m.lastEventId);
      const e = JSON.parse(m.data) as RunEvent;
      setEvents((prev) => [...prev, e]);
      if (e.type === "status" || e.type === "phase_result" || e.type === "error") load().catch(() => undefined);
    };
    for (const t of ["status", "auth", "message", "action", "verify", "proof", "clip", "no_clip", "phase_result", "error"]) source.addEventListener(t, onEvent);
    return () => source.close();
  }, [id, load]);

  useEffect(() => {
    if (run && isActive(run.state)) bottom.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }, [events.length, run]);

  async function act(kind: "approve" | "reject") {
    setBusy(kind);
    setError(null);
    try {
      setRun(await api<Run>(`/runs/${id}/${kind}`, { method: "POST" }));
    } catch (e) {
      setError((e as Error).message);
      await load().catch(() => undefined);
    } finally {
      setBusy(null);
    }
  }

  if (!run) return <main className="mx-auto w-full max-w-3xl flex-1 px-4 py-8 text-sm text-muted-foreground">{error ?? "Loading…"}</main>;

  const clips = events.filter((e) => e.type === "clip");
  const awaiting = run.state === "awaiting_code_approval";
  const checks = { none: "No CI checks", pending: "CI running…", success: "CI passed", failure: "CI failed" }[run.checksState];

  return (
    <main className="mx-auto w-full max-w-3xl flex-1 space-y-6 px-4 py-8 sm:px-6">
      <Link
        href={run.incidentId ? `/fixes/${run.incidentId}` : `/projects/${run.project.slug}`}
        className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
      >
        <ArrowLeft className="size-4" /> {run.incidentId ? "The error it fixes" : run.project.name}
      </Link>

      <div className="space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <RunStateBadge state={run.state} />
          <span className="font-mono text-xs text-muted-foreground">{run.branch}</span>
          {run.agentConnection && (
            <span className="text-xs text-muted-foreground">
              · {run.agentConnection.label}
              {run.authSubscription === true && " (subscription)"}
              {run.authSubscription === false && <span className="text-destructive"> (not on subscription)</span>}
            </span>
          )}
          {run.costUsd != null && <span className="text-xs text-muted-foreground">· ${run.costUsd.toFixed(2)} equiv.</span>}
        </div>
        <p className="whitespace-pre-wrap text-lg">{run.prompt}</p>
      </div>

      {(awaiting || run.prUrl) && (
        <Card className={awaiting ? "ring-2 ring-amber-500/40" : undefined}>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <GitPullRequest className="size-4" />
              {awaiting ? "Review the change" : `PR #${run.prNumber}`}
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            {run.summary && <p className="whitespace-pre-wrap text-sm">{run.summary}</p>}
            {clips.length > 0 && <Clips runId={id} clips={clips} />}
            {run.prUrl && (
              <p className="flex flex-wrap items-center gap-3 text-sm">
                <a href={run.prUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 underline underline-offset-4">
                  Open PR #{run.prNumber} on GitHub <ExternalLink className="size-3.5" />
                </a>
                <span className="text-muted-foreground">{checks}</span>
              </p>
            )}
            {error && <p className="text-sm text-destructive">{error}</p>}
          </CardContent>
          {awaiting && (
            <CardFooter className="mt-4 gap-2 border-t pt-4">
              <Button onClick={() => act("approve")} disabled={busy !== null || run.checksState === "pending"}>
                {busy === "approve" ? "Merging…" : run.checksState === "pending" ? "Waiting for CI…" : "Approve & merge"}
              </Button>
              <Button variant="outline" onClick={() => act("reject")} disabled={busy !== null}>
                {busy === "reject" ? "Closing…" : "Reject"}
              </Button>
            </CardFooter>
          )}
        </Card>
      )}

      {run.state === "in_qa" && run.incidentId && (
        <Link href={`/fixes/${run.incidentId}`} className={buttonVariants({ size: "sm" })}>
          Follow it to QA and review it there
        </Link>
      )}
      {run.state === "failed" && run.error && (
        <p className="rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm whitespace-pre-wrap text-destructive">{run.error}</p>
      )}
      {(run.state === "implementing" || run.state === "queued") && (
        <Button variant="outline" size="sm" onClick={() => act("reject")} disabled={busy !== null}>
          Cancel run
        </Button>
      )}
      {run.state === "merged" && run.prUrl && (
        <a href={run.prUrl} target="_blank" rel="noreferrer" className={buttonVariants({ variant: "outline", size: "sm" })}>
          View merged PR
        </a>
      )}

      <section className="space-y-3">
        <h2 className="text-sm font-medium text-muted-foreground">Activity</h2>
        <ol className="space-y-2">
          {events.map((e, i) => (
            <EventRow key={i} e={e} />
          ))}
          {isActive(run.state) && <li className="animate-pulse pl-19 text-sm text-muted-foreground">working…</li>}
        </ol>
        <div ref={bottom} />
      </section>
    </main>
  );
}

export function RunView() {
  const { id } = useParams<{ id: string }>();
  return <GatedPage>{() => <RunDetail id={id} />}</GatedPage>;
}

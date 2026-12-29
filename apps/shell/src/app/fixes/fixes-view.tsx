"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { ArrowLeft } from "lucide-react";
import { GatedPage } from "@/components/gated-page";
import { PhaseBadge, when } from "@/components/phase-badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { api, type Incident, type IncidentsOverview } from "@/lib/api";

function IncidentRow({ i }: { i: Incident }) {
  return (
    <li>
      <Link href={`/fixes/${i.id}`} className="flex flex-col gap-2 px-4 py-3 hover:bg-muted/50 sm:flex-row sm:items-center sm:gap-4">
        <div className="min-w-0 flex-1">
          <p className="truncate font-mono text-sm">{i.message}</p>
          <p className="text-xs text-muted-foreground">
            {i.project.icon} {i.project.name} · {i.count === 1 ? "once" : `${i.count} times`} · last {when(i.lastSeen)}
            {i.attemptCount > 0 && ` · ${i.attemptCount} ${i.attemptCount === 1 ? "attempt" : "attempts"}`}
            {i.costUsd > 0 && ` · $${i.costUsd.toFixed(2)} equiv.`}
          </p>
        </div>
        <PhaseBadge phase={i.phase} />
      </Link>
    </li>
  );
}

function Fixes() {
  const [data, setData] = useState<IncidentsOverview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [project, setProject] = useState<string | null>(null);
  const [showDone, setShowDone] = useState(false);

  useEffect(() => {
    const load = () =>
      api<IncidentsOverview>("/incidents")
        .then((d) => {
          setData(d);
          setError(null);
        })
        .catch((e: Error) => setError(e.message));
    load();
    const t = setInterval(load, 10_000);
    return () => clearInterval(t);
  }, []);

  const projects = [...new Map(data?.incidents.map((i) => [i.project.slug, i.project.name])).entries()];
  const mine = data?.incidents.filter((i) => !project || i.project.slug === project) ?? [];
  const isDone = (i: Incident) => i.phase === "resolved" || i.phase === "ignored";
  const done = mine.filter(isDone);
  const shown = showDone ? mine : mine.filter((i) => !isDone(i));

  return (
    <main className="mx-auto w-full max-w-4xl flex-1 space-y-6 px-4 py-8 sm:px-6">
      <Link href="/" className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
        <ArrowLeft className="size-4" /> Projects
      </Link>
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Fixes</h1>
        <p className="text-sm text-muted-foreground">Production errors in your published apps, and what was done about each one.</p>
      </div>

      {error && <p className="rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive">{error}</p>}
      {data?.error && (
        <p className="rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive">
          Poof can&apos;t read the app logs right now, so new errors don&apos;t show up here: {data.error}
        </p>
      )}
      {!data && !error && <Skeleton className="h-40 rounded-xl" />}

      {data && (
        <>
          {projects.length > 1 && (
            <div className="flex flex-wrap gap-2" role="group" aria-label="Filter by project">
              {[[null, "All projects"] as const, ...projects].map(([slug, name]) => (
                <Button key={slug ?? ""} size="sm" variant={project === slug ? "secondary" : "ghost"} aria-pressed={project === slug} onClick={() => setProject(slug)}>
                  {name}
                </Button>
              ))}
            </div>
          )}

          {shown.length > 0 ? (
            <ul className="divide-y rounded-xl border">
              {shown.map((i) => (
                <IncidentRow key={i.id} i={i} />
              ))}
            </ul>
          ) : (
            <p className="rounded-xl border border-dashed p-10 text-center text-sm text-muted-foreground">
              {data.enabled ? "No open errors." : "Error detection runs on the hosted Poof only. It is off here."}
            </p>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
            <span>{data.enabled && (data.readTo ? `App logs read up to ${when(data.readTo)}` : "App logs not read yet")}</span>
            {done.length > 0 && (
              <Button size="sm" variant="ghost" onClick={() => setShowDone(!showDone)}>
                {showDone ? "Hide" : "Show"} resolved and ignored ({done.length})
              </Button>
            )}
          </div>
        </>
      )}
    </main>
  );
}

export function FixesView() {
  return <GatedPage>{() => <Fixes />}</GatedPage>;
}

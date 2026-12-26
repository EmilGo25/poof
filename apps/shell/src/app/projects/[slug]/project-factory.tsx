"use client";

import Link from "next/link";
import { PublishBadge } from "@/components/publish-badge";
import { useParams, useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { ArrowLeft, Sparkles } from "lucide-react";
import { AgentPolicyCard } from "@/components/agent-policy";
import { GatedPage } from "@/components/gated-page";
import { RunStateBadge } from "@/components/run-state-badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { api, type Project, type Run } from "@/lib/api";

function Factory({ slug }: { slug: string }) {
  const router = useRouter();
  const [project, setProject] = useState<Project | null>(null);
  const [runs, setRuns] = useState<Run[]>([]);
  const [prompt, setPrompt] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    const projects = await api<Project[]>("/projects");
    const p = projects.find((x) => x.slug === slug) ?? null;
    setProject(p);
    if (p) setRuns(await api<Run[]>(`/runs?projectId=${p.id}`));
  }, [slug]);

  useEffect(() => {
    const first = setTimeout(() => load().catch((e: Error) => setError(e.message)), 0);
    const t = setInterval(() => load().catch(() => undefined), 5000);
    return () => {
      clearTimeout(first);
      clearInterval(t);
    };
  }, [load]);

  async function start(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const run = await api<Run>("/runs", { method: "POST", body: JSON.stringify({ projectSlug: slug, prompt }) });
      router.push(`/runs/${run.id}`);
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  }

  if (!project) {
    return <main className="mx-auto w-full max-w-3xl flex-1 px-4 py-8 text-sm text-muted-foreground">{error ?? "Loading…"}</main>;
  }

  return (
    <main className="mx-auto w-full max-w-3xl flex-1 space-y-6 px-4 py-8 sm:px-6">
      <Link href="/" className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
        <ArrowLeft className="size-4" /> Projects
      </Link>
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">
          {project.icon} {project.name}
        </h1>
        <p className="font-mono text-sm text-muted-foreground">{project.repo.path}</p>
        <div className="mt-2">
          <PublishBadge slug={project.slug} state={project.publish.state} />
        </div>
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Sparkles className="size-4" /> New run
          </CardTitle>
          <CardDescription>
            Describe the change. Claude Code implements it on a branch, runs the checks and opens a PR. Nothing merges
            until you approve it.
          </CardDescription>
        </CardHeader>
        <form onSubmit={start}>
          <CardContent className="space-y-3">
            <textarea
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) e.currentTarget.form?.requestSubmit();
              }}
              rows={5}
              placeholder="e.g. Add a “Clear all” button to the form that resets every field"
              className="w-full resize-y rounded-lg border bg-transparent px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-ring/50"
            />
            {error && <p className="text-sm text-destructive">{error}</p>}
            <div className="flex items-center justify-between">
              <span className="text-xs text-muted-foreground">⌘↵ to start</span>
              <Button type="submit" disabled={busy || prompt.trim().length < 3}>
                {busy ? "Starting…" : "Start run"}
              </Button>
            </div>
          </CardContent>
        </form>
      </Card>

      <AgentPolicyCard slug={slug} />

      <section className="space-y-2">
        <h2 className="text-sm font-medium text-muted-foreground">Runs</h2>
        {runs.length === 0 && <p className="text-sm text-muted-foreground">No runs yet.</p>}
        <ul className="divide-y rounded-xl border">
          {runs.map((r) => (
            <li key={r.id}>
              <Link href={`/runs/${r.id}`} className="flex items-center gap-3 px-4 py-3 hover:bg-muted/50">
                <span className="min-w-0 flex-1 truncate text-sm">{r.prompt.split("\n")[0]}</span>
                {r.prNumber && <span className="font-mono text-xs text-muted-foreground">#{r.prNumber}</span>}
                <RunStateBadge state={r.state} />
                <span className="hidden w-24 text-right text-xs text-muted-foreground sm:inline">
                  {new Date(r.createdAt).toLocaleDateString(undefined, { month: "short", day: "numeric" })}{" "}
                  {new Date(r.createdAt).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })}
                </span>
              </Link>
            </li>
          ))}
        </ul>
      </section>
    </main>
  );
}

export function ProjectFactory() {
  const { slug } = useParams<{ slug: string }>();
  return <GatedPage>{() => <Factory slug={slug} />}</GatedPage>;
}

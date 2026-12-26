"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useState } from "react";
import { ArrowLeft, Check, ExternalLink, Loader2, Lock, Search } from "lucide-react";
import { AppHeader } from "@/components/app-header";
import { ApiDownCard, LoginCard, SetupCard } from "@/components/gate-cards";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { api, type AvailableRepo, type AvailableRepos } from "@/lib/api";
import { useSession } from "@/lib/use-session";

const POLL_MS = 3000;
const POLL_LIMIT_MS = 10 * 60 * 1000;

function RepoPicker() {
  const router = useRouter();
  const [data, setData] = useState<AvailableRepos | null>(null);
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  // The repo whose access the owner is granting on GitHub; registration finishes once it appears.
  const [waitingFor, setWaitingFor] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    api<AvailableRepos>("/projects/available-repos")
      .then(setData)
      .catch((e: Error) => setError(e.message));
  }, []);

  useEffect(load, [load]);

  // Coming back from GitHub's installation page: refresh, so newly granted private repos show up.
  useEffect(() => {
    const onFocus = () => document.visibilityState === "visible" && load();
    document.addEventListener("visibilitychange", onFocus);
    return () => document.removeEventListener("visibilitychange", onFocus);
  }, [load]);

  const filtered = useMemo(
    () => data?.repos.filter((r) => r.fullName.toLowerCase().includes(query.toLowerCase())) ?? null,
    [data, query],
  );

  const register = useCallback(
    async (fullName: string) => {
      setBusy(fullName);
      setError(null);
      try {
        await api("/projects", { method: "POST", body: JSON.stringify({ repoFullName: fullName }) });
        router.push("/");
      } catch (e) {
        setError((e as Error).message);
        setBusy(null);
      }
    },
    [router],
  );

  useEffect(() => {
    if (!waitingFor) return;
    const started = Date.now();
    let stopped = false;
    const timer = setInterval(async () => {
      if (Date.now() - started > POLL_LIMIT_MS) {
        clearInterval(timer);
        setWaitingFor(null);
        setError(`Poof still can't reach ${waitingFor}. Add it to the app's repositories on GitHub, then try again.`);
        return;
      }
      try {
        const { granted } = await api<{ granted: boolean }>(
          `/projects/repo-access?repo=${encodeURIComponent(waitingFor)}`,
        );
        if (granted && !stopped) {
          stopped = true;
          clearInterval(timer);
          setWaitingFor(null);
          await register(waitingFor);
        }
      } catch {
        // A failed check is retried on the next tick.
      }
    }, POLL_MS);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [waitingFor, register]);

  function grant(r: AvailableRepo) {
    setError(null);
    window.open(r.grantUrl ?? data?.grantUrl, "_blank", "noopener");
    setWaitingFor(r.fullName);
  }

  function action(r: AvailableRepo) {
    if (r.registered)
      return (
        <Badge variant="secondary">
          <Check /> Registered
        </Badge>
      );
    if (waitingFor === r.fullName)
      return (
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin" /> Waiting for access on GitHub…
          <Button size="sm" variant="ghost" onClick={() => setWaitingFor(null)}>
            Cancel
          </Button>
        </div>
      );
    if (r.access === "needed")
      return (
        <Button
          size="sm"
          variant="outline"
          disabled={busy !== null || waitingFor !== null}
          onClick={() => grant(r)}
          title="Opens GitHub: add this repo to the Poof GitHub App, then come back"
        >
          Grant access <ExternalLink />
        </Button>
      );
    return (
      <Button size="sm" disabled={busy !== null || waitingFor !== null} onClick={() => register(r.fullName)}>
        {busy === r.fullName ? "Registering…" : "Register"}
      </Button>
    );
  }

  return (
    <main className="mx-auto w-full max-w-3xl flex-1 px-4 py-8 sm:px-6">
      <Link href="/" className="mb-4 inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
        <ArrowLeft className="size-4" /> Projects
      </Link>
      <h1 className="text-2xl font-semibold tracking-tight">Register a project</h1>
      <p className="mb-6 text-sm text-muted-foreground">
        Pick an existing repository. Poof gives it a prod and a QA port on localhost. Repos marked{" "}
        <span className="font-medium text-foreground">Grant access</span> open GitHub, where you add them to the Poof
        GitHub App; registration finishes once Poof can reach them. Private repo not listed?{" "}
        {data ? (
          <a
            href={data.grantUrl}
            target="_blank"
            rel="noopener"
            className="text-foreground underline underline-offset-4"
          >
            Give the app access to it on GitHub
          </a>
        ) : (
          "Give the app access to it on GitHub"
        )}
        , then come back.
      </p>

      <label className="mb-4 flex items-center gap-2 rounded-lg border px-3 py-2 focus-within:ring-2 focus-within:ring-ring/50">
        <Search className="size-4 text-muted-foreground" />
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Filter repositories"
          className="w-full bg-transparent text-sm outline-none"
        />
      </label>

      {error && <p className="mb-4 rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive">{error}</p>}

      {!filtered && !error && (
        <div className="space-y-2">
          {[0, 1, 2, 3].map((i) => (
            <Skeleton key={i} className="h-16 rounded-lg" />
          ))}
        </div>
      )}

      {filtered?.length === 0 && (
        <p className="rounded-lg border border-dashed p-8 text-center text-sm text-muted-foreground">
          No repositories found.
        </p>
      )}

      <ul className="divide-y rounded-lg border">
        {filtered?.map((r) => (
          <li key={r.fullName} className="flex items-center justify-between gap-3 px-4 py-3">
            <div className="min-w-0">
              <div className="flex items-center gap-2 font-medium">
                <span className="truncate">{r.fullName}</span>
                {r.private && <Lock className="size-3.5 shrink-0 text-muted-foreground" aria-label="private" />}
              </div>
              {r.description && <p className="truncate text-sm text-muted-foreground">{r.description}</p>}
            </div>
            {action(r)}
          </li>
        ))}
      </ul>
    </main>
  );
}

export default function NewProjectPage() {
  const session = useSession();
  return (
    <>
      <AppHeader me={session.status === "logged-in" ? session.me : undefined} />
      {session.status === "api-down" && <ApiDownCard />}
      {session.status === "needs-setup" && <SetupCard health={session.health} />}
      {session.status === "logged-out" && <LoginCard health={session.health} />}
      {session.status === "logged-in" && <RepoPicker />}
    </>
  );
}

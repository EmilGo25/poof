"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useState } from "react";
import { ArrowLeft, Check, Lock, Search } from "lucide-react";
import { AppHeader } from "@/components/app-header";
import { ApiDownCard, LoginCard, SetupCard } from "@/components/gate-cards";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { api, type AvailableRepo } from "@/lib/api";
import { useSession } from "@/lib/use-session";

function RepoPicker({ githubAppUrl }: { githubAppUrl: string }) {
  const router = useRouter();
  const [repos, setRepos] = useState<AvailableRepo[] | null>(null);
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api<AvailableRepo[]>("/projects/available-repos")
      .then(setRepos)
      .catch((e: Error) => setError(e.message));
  }, []);

  const filtered = useMemo(
    () => repos?.filter((r) => r.fullName.toLowerCase().includes(query.toLowerCase())) ?? null,
    [repos, query],
  );

  async function register(fullName: string) {
    setBusy(fullName);
    setError(null);
    try {
      await api("/projects", { method: "POST", body: JSON.stringify({ repoFullName: fullName }) });
      router.push("/");
    } catch (e) {
      setError((e as Error).message);
      setBusy(null);
    }
  }

  return (
    <main className="mx-auto w-full max-w-3xl flex-1 px-4 py-8 sm:px-6">
      <Link href="/" className="mb-4 inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
        <ArrowLeft className="size-4" /> Projects
      </Link>
      <h1 className="text-2xl font-semibold tracking-tight">Register a project</h1>
      <p className="mb-6 text-sm text-muted-foreground">
        Pick an existing repository. Poof gives it a prod and a QA port on localhost. Missing a repo?{" "}
        <a href={`${githubAppUrl}/installations/new`} className="text-foreground underline underline-offset-4">
          Install the Poof GitHub App on it
        </a>
        .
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
          No repositories. Install the Poof GitHub App on some first.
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
            {r.registered ? (
              <Badge variant="secondary">
                <Check /> Registered
              </Badge>
            ) : (
              <Button size="sm" disabled={busy !== null} onClick={() => register(r.fullName)}>
                {busy === r.fullName ? "Registering…" : "Register"}
              </Button>
            )}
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
      {session.status === "logged-in" && <RepoPicker githubAppUrl={session.health.githubApp!.url} />}
    </>
  );
}

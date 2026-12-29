"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { Plus } from "lucide-react";
import { AppHeader } from "@/components/app-header";
import { ApiDownCard, LoginCard, SetupCard } from "@/components/gate-cards";
import { BedrockStatusPanel } from "@/components/bedrock-status";
import { ProjectCard } from "@/components/project-card";
import { buttonVariants } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { api, type Project } from "@/lib/api";
import { useSession } from "@/lib/use-session";

function ProjectGrid() {
  const [projects, setProjects] = useState<Project[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = () =>
    api<Project[]>("/projects")
      .then(setProjects)
      .catch((e: Error) => setError(e.message));

  useEffect(() => {
    load();
    const t = setInterval(load, 10_000); // refresh up/down status
    return () => clearInterval(t);
  }, []);

  return (
    <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-8 sm:px-6">
      <div className="mb-6 flex items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Projects</h1>
          <p className="text-sm text-muted-foreground">Your private AI projects. Open one to work in it.</p>
        </div>
        <Link href="/projects/new" className={buttonVariants()}>
          <Plus /> <span className="hidden sm:inline">Register project</span>
        </Link>
      </div>

      {error && <p className="rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive">{error}</p>}

      {!projects && !error && (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-44 rounded-xl" />
          ))}
        </div>
      )}

      {projects?.length === 0 && (
        <div className="rounded-xl border border-dashed p-10 text-center text-sm text-muted-foreground">
          No projects yet.{" "}
          <Link href="/projects/new" className="text-foreground underline underline-offset-4">
            Register your first one
          </Link>
          , for example <span className="font-mono">form-filler</span>.
        </div>
      )}

      {projects && projects.length > 0 && (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {projects.map((p) => (
            <ProjectCard key={p.id} project={p} onRemoved={() => void load()} />
          ))}
        </div>
      )}

      <BedrockStatusPanel />
    </main>
  );
}

export default function Home() {
  const session = useSession();
  const [loginError, setLoginError] = useState<string | null>(null);
  useEffect(() => {
    const t = setTimeout(() => setLoginError(new URLSearchParams(window.location.search).get("error")), 0);
    return () => clearTimeout(t);
  }, []);

  return (
    <>
      <AppHeader me={session.status === "logged-in" ? session.me : undefined} />
      {session.status === "loading" && <div className="flex-1" />}
      {session.status === "api-down" && <ApiDownCard />}
      {session.status === "needs-setup" && <SetupCard health={session.health} />}
      {session.status === "logged-out" && <LoginCard health={session.health} error={loginError} />}
      {session.status === "logged-in" && <ProjectGrid />}
    </>
  );
}

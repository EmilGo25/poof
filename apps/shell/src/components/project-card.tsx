"use client";

import Link from "next/link";
import { useState } from "react";
import { ExternalLink, FileWarning, Sparkles, X } from "lucide-react";
import { PublishBadge } from "@/components/publish-badge";
import { Badge } from "@/components/ui/badge";
import { buttonVariants } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card";
import { api, type Project, type ProjectEnv } from "@/lib/api";

function EnvStatus({ env }: { env: ProjectEnv }) {
  return (
    <span
      className="inline-flex items-center gap-1.5 text-xs text-muted-foreground"
      title={env.hosted ? `Live on AWS: ${env.url}` : `Local, port ${env.port}`}
    >
      <span className={`size-2 rounded-full ${env.up ? "bg-emerald-500" : "bg-muted-foreground/30"}`} />
      {env.hosted ? `${env.name} · AWS` : `${env.name} :${env.port}`}
    </span>
  );
}

/**
 * Removes the project from Poof (red X, top left). Shown only when nothing of it is in AWS; a run
 * in progress disables it, with the reason on hover.
 */
function RemoveButton({ project, onRemoved }: { project: Project; onRemoved: () => void }) {
  const [busy, setBusy] = useState(false);
  const blocked = project.removable.possible ? null : project.removable.reason;
  async function remove() {
    if (
      !window.confirm(
        `Remove ${project.name} from Poof?\n\nThis deletes its runs, history and settings in Poof. The GitHub repo ${project.repo.path} isn't touched, and you can register it again.`,
      )
    )
      return;
    setBusy(true);
    try {
      await api(`/projects/${project.id}`, { method: "DELETE" });
      onRemoved();
    } catch (e) {
      window.alert((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <button
      type="button"
      onClick={() => void remove()}
      disabled={busy || !!blocked}
      title={blocked ?? `Remove ${project.name} from Poof`}
      aria-label={`Remove ${project.name} from Poof`}
      className="absolute -left-2 -top-2 z-10 flex size-6 items-center justify-center rounded-full bg-red-600 text-white shadow-sm ring-2 ring-background transition hover:bg-red-700 disabled:cursor-not-allowed disabled:opacity-40"
    >
      <X className="size-3.5" strokeWidth={3} />
    </button>
  );
}

export function ProjectCard({ project, onRemoved }: { project: Project; onRemoved?: () => void }) {
  const prod = project.environments.find((e) => e.name === "prod");
  const qa = project.environments.find((e) => e.name === "qa");
  // Removable only when nothing is deployed; with a run in progress the X stays, disabled.
  const showRemove = !!onRemoved && !project.removable.deployed;
  return (
    // The X sits on a wrapper: the card clips anything that overflows its edge.
    <div className="relative h-full">
      {showRemove && <RemoveButton project={project} onRemoved={onRemoved!} />}
      <Card className="h-full">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <span className="text-xl leading-none">{project.icon ?? "📦"}</span>
          {project.name}
        </CardTitle>
        <CardDescription className="truncate">
          <a href={project.repo.url} target="_blank" rel="noreferrer" className="hover:underline">
            {project.repo.path}
          </a>
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-1 flex-wrap items-center gap-3">
        {prod && <EnvStatus env={prod} />}
        {qa && <EnvStatus env={qa} />}
        <PublishBadge slug={project.slug} state={project.publish.state} />
        {project.bootstrapState === "pending" && (
          <Badge variant="outline" title="The bootstrap run (poof.yaml, tests, widget) hasn't run yet">
            needs bootstrap
          </Badge>
        )}
        {project.manifestErrors.length > 0 && (
          <Badge variant="destructive" title={project.manifestErrors.join("\n")}>
            <FileWarning /> poof.yaml invalid
          </Badge>
        )}
      </CardContent>
      <CardFooter className="gap-2 border-t pt-4">
        <Link href={`/projects/${project.slug}`} className={buttonVariants({ size: "sm", variant: "secondary" })}>
          <Sparkles /> Factory
        </Link>
        {prod && (
          <a href={prod.url} target="_blank" rel="noreferrer" className={buttonVariants({ size: "sm" })}>
            Open <ExternalLink />
          </a>
        )}
        {qa && (
          <a href={qa.url} target="_blank" rel="noreferrer" className={buttonVariants({ size: "sm", variant: "outline" })}>
            QA
          </a>
        )}
      </CardFooter>
      </Card>
    </div>
  );
}

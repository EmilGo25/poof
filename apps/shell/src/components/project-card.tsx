import Link from "next/link";
import { ExternalLink, FileWarning, Sparkles } from "lucide-react";
import { PublishBadge } from "@/components/publish-badge";
import { Badge } from "@/components/ui/badge";
import { buttonVariants } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card";
import type { Project, ProjectEnv } from "@/lib/api";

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

export function ProjectCard({ project }: { project: Project }) {
  const prod = project.environments.find((e) => e.name === "prod");
  const qa = project.environments.find((e) => e.name === "qa");
  return (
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
  );
}

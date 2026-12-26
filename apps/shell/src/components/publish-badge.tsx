import Link from "next/link";
import { Rocket } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import type { PublishState } from "@/lib/api";

const styles: Record<PublishState, { label: string; className: string }> = {
  unpublished: { label: "Not published", className: "bg-muted text-muted-foreground" },
  publishing: { label: "Deploying", className: "bg-sky-500/15 text-sky-700 dark:text-sky-300" },
  published: { label: "Live", className: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300" },
};

/** The home tile's publish status (D37): opens the project's Publish page. */
export function PublishBadge({ slug, state }: { slug: string; state: PublishState }) {
  const s = styles[state];
  return (
    <Link href={`/projects/${slug}/publish`} title="Open the Publish page">
      <Badge className={`border-transparent ${s.className}`}>
        <Rocket /> {s.label}
      </Badge>
    </Link>
  );
}

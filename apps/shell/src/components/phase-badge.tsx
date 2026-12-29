import { Badge } from "@/components/ui/badge";
import type { IncidentPhase } from "@/lib/api";

const you = "bg-amber-500/15 text-amber-700 dark:text-amber-300";
const busy = "bg-sky-500/15 text-sky-700 dark:text-sky-300";
const bad = "bg-destructive/10 text-destructive";
const quiet = "bg-muted text-muted-foreground";

const styles: Record<IncidentPhase, { label: string; className: string }> = {
  review: { label: "Waiting for your review", className: you },
  promote: { label: "Ready to promote", className: you },
  stopped: { label: "Release stopped", className: bad },
  new: { label: "Not fixed", className: bad },
  returned: { label: "Came back", className: bad },
  fix_failed: { label: "Attempt failed", className: bad },
  release_failed: { label: "Release failed", className: bad },
  fixing: { label: "Fixing…", className: busy },
  testing: { label: "Testing on QA…", className: busy },
  releasing: { label: "Releasing…", className: busy },
  shipped: { label: "Fix is live", className: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300" },
  resolved: { label: "Resolved", className: quiet },
  ignored: { label: "Ignored", className: quiet },
};

export function PhaseBadge({ phase }: { phase: IncidentPhase }) {
  const s = styles[phase];
  return <Badge className={`border-transparent ${s.className}`}>{s.label}</Badge>;
}

export const when = (ts: string) =>
  new Date(ts).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });

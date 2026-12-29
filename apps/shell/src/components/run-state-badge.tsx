import { Badge } from "@/components/ui/badge";
import type { RunState } from "@/lib/api";

const styles: Record<RunState, { label: string; className: string }> = {
  queued: { label: "Queued", className: "bg-muted text-muted-foreground" },
  implementing: { label: "Implementing…", className: "bg-sky-500/15 text-sky-700 dark:text-sky-300" },
  awaiting_code_approval: { label: "Awaiting your approval", className: "bg-amber-500/15 text-amber-700 dark:text-amber-300" },
  in_qa: { label: "On its way through QA", className: "bg-sky-500/15 text-sky-700 dark:text-sky-300" },
  merging: { label: "Merging…", className: "bg-sky-500/15 text-sky-700 dark:text-sky-300" },
  merged: { label: "Merged", className: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300" },
  no_changes: { label: "No changes", className: "bg-muted text-muted-foreground" },
  rejected: { label: "Rejected", className: "bg-muted text-muted-foreground" },
  failed: { label: "Failed", className: "bg-destructive/10 text-destructive" },
};

export function RunStateBadge({ state }: { state: RunState }) {
  const s = styles[state];
  return <Badge className={`border-transparent ${s.className}`}>{s.label}</Badge>;
}

export const isActive = (s: RunState) => s === "queued" || s === "implementing" || s === "merging";

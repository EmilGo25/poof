"use client";

import { useEffect, useState } from "react";
import { ShieldCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
import { api, type AgentPolicy, type Connection } from "@/lib/api";

const inputClass =
  "w-full rounded-lg border bg-transparent px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-ring/50";

/**
 * Per-project agent settings: which connection, and caps on cost, turns and tools. Stored in
 * Poof (not the repo), so the agent can't raise its own limits.
 */
export function AgentPolicyCard({ slug }: { slug: string }) {
  const [open, setOpen] = useState(false);
  const [connections, setConnections] = useState<Connection[]>([]);
  const [policy, setPolicy] = useState<AgentPolicy | null>(null);
  const [budget, setBudget] = useState("");
  const [turns, setTurns] = useState("");
  const [tools, setTools] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    Promise.all([api<Connection[]>("/connections"), api<AgentPolicy>(`/projects/${slug}/agent-policy`)])
      .then(([c, p]) => {
        setConnections(c);
        setPolicy(p);
        setBudget(p.maxBudgetUsd?.toString() ?? "");
        setTurns(p.maxTurns?.toString() ?? "");
        setTools(p.disallowedTools.join("\n"));
      })
      .catch((e: Error) => setMessage({ ok: false, text: e.message }));
  }, [slug]);

  if (!policy) return null;
  const def = connections.find((c) => c.isDefault);
  const current = connections.find((c) => c.id === policy.agentConnectionId) ?? def;
  const summary = [
    current ? `${current.label}${policy.agentConnectionId ? "" : " (default)"}` : "No connection",
    policy.maxBudgetUsd ? `$${policy.maxBudgetUsd}/run cap` : "no cost cap",
    policy.maxTurns ? `${policy.maxTurns} turns max` : null,
    policy.disallowedTools.length ? `${policy.disallowedTools.length} blocked rule(s)` : null,
  ]
    .filter(Boolean)
    .join(" · ");

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setMessage(null);
    try {
      const next = await api<AgentPolicy>(`/projects/${slug}/agent-policy`, {
        method: "PUT",
        body: JSON.stringify({
          agentConnectionId: policy!.agentConnectionId,
          maxBudgetUsd: budget.trim() ? Number(budget) : null,
          maxTurns: turns.trim() ? Number(turns) : null,
          disallowedTools: tools.split("\n").map((t) => t.trim()).filter(Boolean),
        }),
      });
      setPolicy(next);
      setMessage({ ok: true, text: "Saved. Applies to the next run." });
    } catch (err) {
      setMessage({ ok: false, text: (err as Error).message });
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="rounded-xl border">
      <button type="button" onClick={() => setOpen(!open)} className="flex w-full items-center gap-2 px-4 py-3 text-left text-sm">
        <ShieldCheck className="size-4 text-muted-foreground" />
        <span className="font-medium">Agent settings</span>
        <span className="min-w-0 flex-1 truncate text-muted-foreground">{summary}</span>
        <span className="text-xs text-muted-foreground">{open ? "Hide" : "Edit"}</span>
      </button>
      {open && (
        <form onSubmit={save} className="space-y-3 border-t px-4 py-4">
          <label className="block space-y-1 text-sm">
            <span className="text-muted-foreground">Connection</span>
            <select
              value={policy.agentConnectionId ?? ""}
              onChange={(e) => setPolicy({ ...policy, agentConnectionId: e.target.value || null })}
              className={inputClass}
            >
              <option value="">Default{def ? ` (${def.label})` : ""}</option>
              {connections.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.label} · {c.agentLabel}
                </option>
              ))}
            </select>
          </label>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="space-y-1 text-sm">
              <span className="text-muted-foreground">Max cost per run (USD, API-price equivalent)</span>
              <input type="number" min="0.1" step="0.1" value={budget} onChange={(e) => setBudget(e.target.value)} placeholder="no cap" className={inputClass} />
            </label>
            <label className="space-y-1 text-sm">
              <span className="text-muted-foreground">Max agent turns per run</span>
              <input type="number" min="1" max="500" step="1" value={turns} onChange={(e) => setTurns(e.target.value)} placeholder="80" className={inputClass} />
            </label>
          </div>
          <label className="block space-y-1 text-sm">
            <span className="text-muted-foreground">
              Blocked tools, one per line, e.g. <code className="font-mono">Bash(psql:*)</code>. Pushing, remotes and web access are
              always blocked.
            </span>
            <textarea value={tools} onChange={(e) => setTools(e.target.value)} rows={3} className={`${inputClass} font-mono`} />
          </label>
          {message && <p className={`text-sm ${message.ok ? "text-emerald-700 dark:text-emerald-300" : "text-destructive"}`}>{message.text}</p>}
          <Button type="submit" size="sm" disabled={busy}>
            {busy ? "Saving…" : "Save agent settings"}
          </Button>
        </form>
      )}
    </section>
  );
}

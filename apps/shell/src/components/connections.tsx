"use client";

import { useCallback, useEffect, useState } from "react";
import { Plug, Plus, Star } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card";
import { api, type AgentKind, type Connection } from "@/lib/api";

const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "never");

const statusStyle: Record<Connection["status"], { dot: string; label: string }> = {
  ok: { dot: "bg-emerald-500", label: "Working" },
  error: { dot: "bg-destructive", label: "Not working" },
  unverified: { dot: "bg-muted-foreground/40", label: "Not tested yet" },
};

const inputClass =
  "w-full rounded-lg border bg-transparent px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-ring/50";

function CredentialField({ value, onChange, placeholder }: { value: string; onChange: (v: string) => void; placeholder: string }) {
  return (
    <input
      type="password"
      autoComplete="off"
      spellCheck={false}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      placeholder={placeholder}
      className={`${inputClass} font-mono`}
    />
  );
}

function ConnectionRow({ c, kinds, onChange }: { c: Connection; kinds: AgentKind[]; onChange: () => void }) {
  const [mode, setMode] = useState<"idle" | "replace" | "delete">("idle");
  const [credential, setCredential] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const auth = kinds.find((k) => k.kind === c.agent)?.authKinds.find((a) => a.kind === c.authKind);
  const s = statusStyle[c.status];

  async function run(name: string, fn: () => Promise<unknown>, ok?: string) {
    setBusy(name);
    setMessage(null);
    try {
      await fn();
      if (ok) setMessage({ ok: true, text: ok });
      setMode("idle");
      setCredential("");
      onChange();
    } catch (e) {
      setMessage({ ok: false, text: (e as Error).message });
    } finally {
      setBusy(null);
    }
  }

  async function test() {
    setBusy("test");
    setMessage(null);
    try {
      const r = await api<{ ok: boolean; detail: string; subscription: boolean | null }>(`/connections/${c.id}/test`, { method: "POST" });
      setMessage({ ok: r.ok, text: r.ok ? `Works: ${r.detail}` : `Failed: ${r.detail}` });
      onChange();
    } catch (e) {
      setMessage({ ok: false, text: (e as Error).message });
    } finally {
      setBusy(null);
    }
  }

  return (
    <li className="space-y-3 px-4 py-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium">{c.label}</span>
            {c.isDefault && (
              <Badge variant="secondary" className="gap-1">
                <Star className="size-3" /> Default
              </Badge>
            )}
            <span className="text-xs text-muted-foreground">
              {c.agentLabel} · {c.authLabel}
              {c.plan && <> · {c.plan} plan</>}
            </span>
          </div>
          <p className="flex items-center gap-2 text-sm">
            <span className={`size-2 rounded-full ${s.dot}`} /> {s.label}
            {c.statusDetail && c.status !== "unverified" && (
              <span className="truncate text-xs text-muted-foreground" title={c.statusDetail}>
                · {c.statusDetail}
              </span>
            )}
          </p>
          <p className="text-xs text-muted-foreground">
            Credential set {when(c.credentialSetAt)} · last tested {when(c.lastCheckedAt)} · last used {when(c.lastUsedAt)}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="outline" onClick={test} disabled={busy !== null}>
            {busy === "test" ? "Testing…" : "Test"}
          </Button>
          {!c.isDefault && (
            <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => run("default", () => api(`/connections/${c.id}/default`, { method: "POST" }))}>
              Make default
            </Button>
          )}
          <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => setMode(mode === "replace" ? "idle" : "replace")}>
            Replace credential
          </Button>
          <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => setMode(mode === "delete" ? "idle" : "delete")}>
            Delete
          </Button>
        </div>
      </div>

      {mode === "replace" && (
        <form
          className="space-y-2"
          onSubmit={(e) => {
            e.preventDefault();
            run("replace", () => api(`/connections/${c.id}/credential`, { method: "PUT", body: JSON.stringify({ credential }) }), "Credential replaced. Test it to confirm.");
          }}
        >
          {auth && <p className="text-xs text-muted-foreground">{auth.howTo}</p>}
          <div className="flex gap-2">
            <CredentialField value={credential} onChange={setCredential} placeholder={auth?.placeholder ?? ""} />
            <Button type="submit" size="sm" disabled={busy !== null || credential.trim().length < 20}>
              {busy === "replace" ? "Saving…" : "Save"}
            </Button>
          </div>
        </form>
      )}

      {mode === "delete" && (
        <div className="space-y-2 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm">
          <p>
            Delete <span className="font-medium">{c.label}</span>? Poof deletes its copy of the credential (AWS keeps it recoverable for 7
            days). Projects using it switch to the default connection. To revoke the token itself, do it on the provider&apos;s site.
          </p>
          <div className="flex gap-2">
            <Button size="sm" variant="destructive" disabled={busy !== null} onClick={() => run("delete", () => api(`/connections/${c.id}`, { method: "DELETE" }))}>
              {busy === "delete" ? "Deleting…" : "Delete connection"}
            </Button>
            <Button size="sm" variant="outline" onClick={() => setMode("idle")}>
              Cancel
            </Button>
          </div>
        </div>
      )}

      {message && <p className={`text-sm ${message.ok ? "text-emerald-700 dark:text-emerald-300" : "text-destructive"}`}>{message.text}</p>}
    </li>
  );
}

function AddConnection({ kinds, onAdded, onCancel }: { kinds: AgentKind[]; onAdded: () => void; onCancel?: () => void }) {
  const [agent, setAgent] = useState(kinds[0]?.kind ?? "");
  const agentInfo = kinds.find((k) => k.kind === agent);
  const [authKind, setAuthKind] = useState(agentInfo?.authKinds[0]?.kind ?? "");
  const auth = agentInfo?.authKinds.find((a) => a.kind === authKind);
  const [label, setLabel] = useState(auth?.label ?? "");
  const [credential, setCredential] = useState("");
  const [makeDefault, setMakeDefault] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api("/connections", { method: "POST", body: JSON.stringify({ agent, authKind, label, credential, makeDefault }) });
      onAdded();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={save} className="space-y-3 px-4 py-4">
      <div className="grid gap-3 sm:grid-cols-3">
        <label className="space-y-1 text-sm">
          <span className="text-muted-foreground">Agent</span>
          <select value={agent} onChange={(e) => setAgent(e.target.value)} className={inputClass}>
            {kinds.map((k) => (
              <option key={k.kind} value={k.kind}>
                {k.label}
              </option>
            ))}
          </select>
        </label>
        <label className="space-y-1 text-sm">
          <span className="text-muted-foreground">Sign-in method</span>
          <select
            value={authKind}
            onChange={(e) => {
              setAuthKind(e.target.value);
              setLabel(agentInfo?.authKinds.find((a) => a.kind === e.target.value)?.label ?? "");
            }}
            className={inputClass}
          >
            {agentInfo?.authKinds.map((a) => (
              <option key={a.kind} value={a.kind}>
                {a.label}
              </option>
            ))}
          </select>
        </label>
        <label className="space-y-1 text-sm">
          <span className="text-muted-foreground">Name</span>
          <input value={label} onChange={(e) => setLabel(e.target.value)} className={inputClass} maxLength={80} />
        </label>
      </div>
      {auth && <p className="text-xs text-muted-foreground">{auth.howTo} It goes straight to AWS Secrets Manager; Poof never shows it again.</p>}
      <CredentialField value={credential} onChange={setCredential} placeholder={auth?.placeholder ?? ""} />
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={makeDefault} onChange={(e) => setMakeDefault(e.target.checked)} /> Make this the default
      </label>
      {error && <p className="text-sm text-destructive">{error}</p>}
      <div className="flex gap-2">
        <Button type="submit" disabled={busy || credential.trim().length < 20 || !label.trim()}>
          {busy ? "Saving…" : "Add connection"}
        </Button>
        {onCancel && (
          <Button type="button" variant="outline" onClick={onCancel}>
            Cancel
          </Button>
        )}
      </div>
    </form>
  );
}

/** Settings → Connections: the coding-agent accounts Poof can run with. */
export function ConnectionsCard() {
  const [kinds, setKinds] = useState<AgentKind[]>([]);
  const [connections, setConnections] = useState<Connection[] | null>(null);
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => api<Connection[]>("/connections").then(setConnections), []);
  useEffect(() => {
    Promise.all([api<AgentKind[]>("/agents").then(setKinds), load()]).catch((e: Error) => setError(e.message));
  }, [load]);

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Plug className="size-4" /> Connections
        </CardTitle>
        <CardDescription>
          Coding-agent accounts the factory runs with. Credentials live only in AWS Secrets Manager. Each project uses the default
          connection unless its agent settings pick another.
        </CardDescription>
      </CardHeader>
      <CardContent className="px-0">
        {error && <p className="px-4 text-sm text-destructive">{error}</p>}
        {connections && kinds.length > 0 && (
          <ul className="divide-y border-y">
            {connections.map((c) => (
              <ConnectionRow key={c.id} c={c} kinds={kinds} onChange={() => load().catch(() => undefined)} />
            ))}
            {(adding || connections.length === 0) && (
              <li>
                <AddConnection
                  kinds={kinds}
                  onAdded={() => {
                    setAdding(false);
                    load().catch(() => undefined);
                  }}
                  onCancel={connections.length ? () => setAdding(false) : undefined}
                />
              </li>
            )}
          </ul>
        )}
      </CardContent>
      {connections && connections.length > 0 && !adding && (
        <CardFooter className="mt-4 border-t pt-4">
          <Button variant="outline" size="sm" onClick={() => setAdding(true)}>
            <Plus /> Add connection
          </Button>
        </CardFooter>
      )}
    </Card>
  );
}

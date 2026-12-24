"use client";

import { useEffect, useState } from "react";
import { Check, KeyRound } from "lucide-react";
import { GatedPage } from "@/components/gated-page";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card";
import { api } from "@/lib/api";

interface TokenStatus {
  configured: boolean;
  lastChangedAt: string | null;
  secretId: string;
}

function ClaudeTokenCard() {
  const [status, setStatus] = useState<TokenStatus | null>(null);
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);

  const load = () =>
    api<TokenStatus>("/settings/claude-token")
      .then(setStatus)
      .catch((e: Error) => setMessage({ ok: false, text: e.message }));
  useEffect(() => {
    load();
  }, []);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setMessage(null);
    try {
      await api("/settings/claude-token", { method: "PUT", body: JSON.stringify({ token }) });
      setToken("");
      setMessage({ ok: true, text: "Saved to AWS Secrets Manager." });
      await load();
    } catch (err) {
      setMessage({ ok: false, text: (err as Error).message });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <KeyRound className="size-4" /> Claude subscription
        </CardTitle>
        <CardDescription>
          The factory runs Claude Code with your subscription. In a terminal, run{" "}
          <code className="font-mono">claude setup-token</code> and paste the token here. It goes straight to AWS
          Secrets Manager (<span className="font-mono">{status?.secretId ?? "…"}</span>); Poof never shows it again.
        </CardDescription>
      </CardHeader>
      <form onSubmit={save}>
        <CardContent className="space-y-3">
          {status && (
            <p className="flex items-center gap-2 text-sm">
              {status.configured ? (
                <>
                  <Check className="size-4 text-emerald-600" /> Token set
                  {status.lastChangedAt && (
                    <span className="text-muted-foreground">· updated {new Date(status.lastChangedAt).toLocaleString()}</span>
                  )}
                </>
              ) : (
                <span className="text-amber-700 dark:text-amber-300">No token yet: the factory can&apos;t run until you add one.</span>
              )}
            </p>
          )}
          <input
            type="password"
            autoComplete="off"
            spellCheck={false}
            value={token}
            onChange={(e) => setToken(e.target.value)}
            placeholder="sk-ant-oat01-…"
            className="w-full rounded-lg border bg-transparent px-3 py-2 font-mono text-sm outline-none focus:ring-2 focus:ring-ring/50"
          />
          {message && (
            <p className={`text-sm ${message.ok ? "text-emerald-700 dark:text-emerald-300" : "text-destructive"}`}>{message.text}</p>
          )}
        </CardContent>
        <CardFooter className="mt-4 border-t pt-4">
          <Button type="submit" disabled={busy || token.trim().length < 20}>
            {busy ? "Saving…" : status?.configured ? "Replace token" : "Save token"}
          </Button>
        </CardFooter>
      </form>
    </Card>
  );
}

export default function SettingsPage() {
  return (
    <GatedPage>
      {() => (
        <main className="mx-auto w-full max-w-2xl flex-1 space-y-6 px-4 py-8 sm:px-6">
          <h1 className="text-2xl font-semibold tracking-tight">Settings</h1>
          <ClaudeTokenCard />
        </main>
      )}
    </GatedPage>
  );
}

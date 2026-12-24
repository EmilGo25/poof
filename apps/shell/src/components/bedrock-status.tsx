"use client";

import { useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { api } from "@/lib/api";

interface BedrockStatus {
  modelId: string;
  region: string;
  access: "unknown" | "ready" | "not_ready" | "quota" | "denied" | "error";
  message: string;
  checkedAt: string | null;
  nextCheckAt: string | null;
}

const dot: Record<BedrockStatus["access"], string> = {
  unknown: "bg-muted-foreground/30",
  ready: "bg-emerald-500",
  not_ready: "bg-amber-500",
  quota: "bg-amber-500",
  denied: "bg-destructive",
  error: "bg-destructive",
};

const label: Record<BedrockStatus["access"], string> = {
  unknown: "Not checked",
  ready: "Ready",
  not_ready: "Model access not ready yet",
  quota: "Daily token quota reached",
  denied: "Access denied",
  error: "Error",
};

/** Chat-model status (Claude on Bedrock). Checks run only on click; the API rate-limits them. */
export function BedrockStatusPanel() {
  const [status, setStatus] = useState<BedrockStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(0);

  useEffect(() => {
    api<BedrockStatus>("/integrations/bedrock").then(setStatus).catch(() => undefined);
    const tick = () => setNow(Date.now());
    const first = setTimeout(tick, 0);
    const t = setInterval(tick, 15_000);
    return () => {
      clearTimeout(first);
      clearInterval(t);
    };
  }, []);

  async function check() {
    setBusy(true);
    try {
      setStatus(await api<BedrockStatus>("/integrations/bedrock/check", { method: "POST" }));
      setNow(Date.now());
    } finally {
      setBusy(false);
    }
  }

  if (!status) return null;
  const waitUntil = status.nextCheckAt ? new Date(status.nextCheckAt) : null;
  const waiting = waitUntil !== null && waitUntil.getTime() > now;

  return (
    <section className="mt-10 rounded-xl border p-4 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2 font-medium">
            <span className={`size-2 rounded-full ${dot[status.access]}`} />
            Chat model · Claude on Bedrock: {label[status.access]}
          </div>
          <p className="mt-1 font-mono text-xs text-muted-foreground">
            {status.modelId} · {status.region}
          </p>
        </div>
        <Button size="sm" variant="outline" onClick={check} disabled={busy || waiting}>
          <RefreshCw className={busy ? "animate-spin" : ""} />
          {waiting ? `Retry after ${waitUntil!.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}` : "Check"}
        </Button>
      </div>
      {status.access !== "unknown" && <p className="mt-2 text-muted-foreground">{status.message}</p>}
    </section>
  );
}

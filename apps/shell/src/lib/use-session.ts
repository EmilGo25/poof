"use client";

import { useEffect, useState } from "react";
import { api, ApiError, type Health, type Me } from "./api";

export type SessionState =
  | { status: "loading" }
  | { status: "api-down" }
  | { status: "needs-setup"; health: Health }
  | { status: "logged-out"; health: Health }
  | { status: "logged-in"; health: Health; me: Me };

/** Resolves first-run setup → login → owner session, in that order. */
export function useSession(): SessionState {
  const [state, setState] = useState<SessionState>({ status: "loading" });
  useEffect(() => {
    let cancelled = false;
    (async () => {
      let health: Health;
      try {
        health = await api<Health>("/health");
      } catch {
        if (!cancelled) setState({ status: "api-down" });
        return;
      }
      if (!health.githubApp) {
        if (!cancelled) setState({ status: "needs-setup", health });
        return;
      }
      try {
        const me = await api<Me>("/auth/me");
        if (!cancelled) setState({ status: "logged-in", health, me });
      } catch (e) {
        if (!cancelled) setState(e instanceof ApiError && e.status === 401 ? { status: "logged-out", health } : { status: "api-down" });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);
  return state;
}

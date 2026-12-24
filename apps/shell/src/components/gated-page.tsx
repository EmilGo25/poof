"use client";

import { AppHeader } from "@/components/app-header";
import { ApiDownCard, LoginCard, SetupCard } from "@/components/gate-cards";
import type { Health, Me } from "@/lib/api";
import { useSession } from "@/lib/use-session";

/** Renders children only for the logged-in owner; otherwise the right setup/login card. */
export function GatedPage({ children }: { children: (s: { me: Me; health: Health }) => React.ReactNode }) {
  const session = useSession();
  return (
    <>
      <AppHeader me={session.status === "logged-in" ? session.me : undefined} />
      {session.status === "api-down" && <ApiDownCard />}
      {session.status === "needs-setup" && <SetupCard health={session.health} />}
      {session.status === "logged-out" && <LoginCard health={session.health} />}
      {session.status === "logged-in" && children({ me: session.me, health: session.health })}
    </>
  );
}

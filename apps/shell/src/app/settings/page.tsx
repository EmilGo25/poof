"use client";

import { ConnectionsCard } from "@/components/connections";
import { GatedPage } from "@/components/gated-page";

export default function SettingsPage() {
  return (
    <GatedPage>
      {() => (
        <main className="mx-auto w-full max-w-3xl flex-1 space-y-6 px-4 py-8 sm:px-6">
          <h1 className="text-2xl font-semibold tracking-tight">Settings</h1>
          <ConnectionsCard />
        </main>
      )}
    </GatedPage>
  );
}

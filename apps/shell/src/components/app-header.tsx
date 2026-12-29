"use client";

import Link from "next/link";
import { Bandage, LogOut, Settings } from "lucide-react";
import { api, type Me } from "@/lib/api";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Button, buttonVariants } from "@/components/ui/button";

export function PoofMark() {
  return (
    <Link href="/" className="flex items-center gap-2 font-semibold tracking-tight">
      <span className="inline-flex size-7 items-center justify-center rounded-full bg-primary text-primary-foreground text-sm">
        ✦
      </span>
      poof
    </Link>
  );
}

export function AppHeader({ me }: { me?: Me }) {
  async function logout() {
    await api("/auth/logout", { method: "POST" });
    window.location.href = "/";
  }
  return (
    <header className="sticky top-0 z-10 border-b bg-background/80 backdrop-blur">
      <div className="mx-auto flex h-14 max-w-6xl items-center justify-between px-4 sm:px-6">
        <PoofMark />
        {me && (
          <div className="flex items-center gap-2">
            <Link href="/fixes" className={buttonVariants({ variant: "ghost", size: "sm" })}>
              <Bandage /> Fixes
            </Link>
            <Avatar className="size-7">
              <AvatarImage src={me.avatarUrl} alt={me.login} />
              <AvatarFallback>{me.login.slice(0, 2).toUpperCase()}</AvatarFallback>
            </Avatar>
            <span className="hidden text-sm text-muted-foreground sm:inline">{me.login}</span>
            <Link href="/settings" aria-label="Settings" className="inline-flex size-7 items-center justify-center rounded-md hover:bg-muted">
              <Settings className="size-4" />
            </Link>
            <Button variant="ghost" size="icon-sm" onClick={logout} aria-label="Log out">
              <LogOut />
            </Button>
          </div>
        )}
      </div>
    </header>
  );
}

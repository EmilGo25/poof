import { ServerCrash, Sparkles } from "lucide-react";
import { GithubMark as Github } from "@/components/github-mark";
import { buttonVariants } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card";
import type { Health } from "@/lib/api";

function Centered({ children }: { children: React.ReactNode }) {
  return <div className="mx-auto flex w-full max-w-md flex-1 items-center px-4 py-16">{children}</div>;
}

export function ApiDownCard() {
  return (
    <Centered>
      <Card className="w-full">
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <ServerCrash className="size-4" /> Poof API is not reachable
          </CardTitle>
          <CardDescription>
            Start it with <code className="font-mono">npm run dev</code> at the repo root, and make sure Postgres is up
            (<code className="font-mono">npm run db:up</code>).
          </CardDescription>
        </CardHeader>
      </Card>
    </Centered>
  );
}

export function SetupCard({ health }: { health: Health }) {
  return (
    <Centered>
      <Card className="w-full">
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Sparkles className="size-4" /> Welcome to Poof
          </CardTitle>
          <CardDescription>
            First, create your private Poof GitHub App. GitHub creates it from a manifest in one click. It is used to
            log you in and to give the factory short-lived access to the repositories you choose.
          </CardDescription>
        </CardHeader>
        <CardContent className="text-sm text-muted-foreground">
          After creating it, GitHub asks which repositories to install it on. Pick at least{" "}
          <span className="font-mono">form-filler</span>.
        </CardContent>
        <CardFooter className="border-t pt-4">
          <a href={health.setupUrl} className={buttonVariants({ className: "w-full" })}>
            <Github /> Create GitHub App
          </a>
        </CardFooter>
      </Card>
    </Centered>
  );
}

const loginErrors: Record<string, string> = {
  not_owner: "That GitHub account isn't this Poof's owner.",
  state: "Login expired or was tampered with. Please try again.",
};

export function LoginCard({ health, error }: { health: Health; error?: string | null }) {
  return (
    <Centered>
      <Card className="w-full">
        <CardHeader>
          <CardTitle>Sign in to Poof</CardTitle>
          <CardDescription>Your personal gateway to your AI projects.</CardDescription>
        </CardHeader>
        {error && (
          <CardContent>
            <p className="rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive">
              {loginErrors[error] ?? "Login failed."}
            </p>
          </CardContent>
        )}
        <CardFooter className="border-t pt-4">
          <a href={health.loginUrl} className={buttonVariants({ className: "w-full" })}>
            <Github /> Continue with GitHub
          </a>
        </CardFooter>
      </Card>
    </Centered>
  );
}

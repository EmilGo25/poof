import { CheckCircle2, XCircle } from "lucide-react";
import type { Proof } from "@/lib/api";

const Output = ({ title, text }: { title: string; text: string }) => (
  <div className="space-y-1">
    <p className="text-xs text-muted-foreground">{title}</p>
    <pre className="max-h-60 overflow-auto rounded-lg bg-muted p-3 text-xs">{text || "(no output)"}</pre>
  </div>
);

/** Whether the fix's regression test caught the bug, with both outputs to judge it by. */
export function ProofResult({ proof }: { proof: Proof }) {
  return (
    <details className="min-w-0 flex-1 text-sm">
      <summary className="cursor-pointer">
        {proof.ok ? (
          <CheckCircle2 className="mr-2 inline size-4 text-emerald-600" />
        ) : (
          <XCircle className="mr-2 inline size-4 text-destructive" />
        )}
        {proof.ok ? "Proven: the test fails on the old code and passes with the fix" : `Not proven: ${proof.reason}`}
      </summary>
      <div className="mt-2 space-y-3">
        {proof.command && <p className="font-mono text-xs break-all">{proof.command}</p>}
        {(proof.ok || proof.oldOutput) && <Output title="On the old code" text={proof.oldOutput} />}
        {(proof.ok || proof.fixedOutput) && <Output title="With the fix" text={proof.fixedOutput} />}
      </div>
    </details>
  );
}

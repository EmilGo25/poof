"use client";

import { useEffect, useState } from "react";
import { type Clip, objectUrl } from "@/lib/api";

function Player({ runId, clip }: { runId: string; clip: Clip }) {
  const [media, setMedia] = useState<{ url: string; type: string } | null>(null);
  const [failed, setFailed] = useState(false);
  const title = clip.version === "old" ? "Before: the error" : "After: with the fix";

  useEffect(() => {
    let current: string | null = null;
    let gone = false;
    objectUrl(`/runs/${runId}/clips/${clip.version}`)
      .then((m) => {
        if (gone) return URL.revokeObjectURL(m.url);
        current = m.url;
        setMedia(m);
      })
      .catch(() => setFailed(true));
    return () => {
      gone = true;
      if (current) URL.revokeObjectURL(current);
    };
  }, [runId, clip.version]);

  return (
    <figure className="min-w-0 space-y-2">
      <figcaption className="text-sm font-medium">{title}</figcaption>
      <div className="flex aspect-video items-center justify-center overflow-hidden rounded-lg border bg-muted text-xs text-muted-foreground">
        {!media && (failed ? "Couldn't load the clip" : "Loading…")}
        {media?.type.startsWith("video/") && <video src={media.url} controls muted playsInline preload="auto" aria-label={title} className="size-full" />}
        {/* eslint-disable-next-line @next/next/no-img-element -- an object URL, nothing to optimize */}
        {media?.type.startsWith("image/") && <img src={media.url} alt={title} className="size-full object-contain" />}
      </div>
      <p className="text-xs break-words text-muted-foreground">{clip.problems.length ? clip.problems.join(" · ") : "No error"}</p>
    </figure>
  );
}

/** The error replayed on the old code, next to the same steps with the fix. */
export function Clips({ runId, clips }: { runId: string; clips: Clip[] }) {
  return (
    <div className="space-y-3">
      <div className="grid gap-4 sm:grid-cols-2">
        {clips.map((c) => (
          <Player key={c.version} runId={runId} clip={c} />
        ))}
      </div>
      <p className="text-xs text-muted-foreground">A replay with made-up data, not a recording of a visitor.</p>
    </div>
  );
}

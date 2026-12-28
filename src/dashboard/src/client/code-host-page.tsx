import { useEffect, useRef } from "react";
import type { CodeHostGuide } from "../../../plugins";
import { initializeCodeHostRepositories } from "./code-host-repositories";
import { readCsrfToken } from "./csrf";

let running: { guide: CodeHostGuide; localOwner: boolean } | null = null;

export function setRunningCodeHost(guide: CodeHostGuide | undefined, localOwner: boolean): void {
  running = guide ? { guide, localOwner } : null;
}

/* Why: The repositories belong to the running code host, so they show on its own plugin page and on no other. */
export function CodeHostRepositories({ id }: { id: string }) {
  const place = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (running?.guide.id !== id) return;
    const root = place.current!;
    initializeCodeHostRepositories(
      root,
      readCsrfToken(document),
      running.guide,
      running.localOwner,
    );
    return () => root.replaceChildren();
  }, [id]);
  return <div ref={place} />;
}

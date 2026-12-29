import { useEffect, useRef } from "react";
import { readCsrfToken } from "./csrf";
import { runningCodeHost } from "./running-code-host";
import { initializeWorkspaceGitHub } from "./workspace-github";

/* Why: The app and the repositories belong to the running code host, so they show on its own plugin page and on no other. */
export function CodeHostSetupPart({ id }: { id: string }) {
  const place = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const running = runningCodeHost();
    if (running?.guide.app === undefined || running.guide.id !== id) return;
    const { guide, localOwner } = running;
    const root = place.current!;
    let left = false;
    // Invariant: This part draws its own markup at once, which React refuses while it runs an effect.
    queueMicrotask(() => {
      if (!left) initializeWorkspaceGitHub(root, readCsrfToken(document), guide, localOwner);
    });
    return () => {
      left = true;
      root.replaceChildren();
    };
  }, [id]);
  return <div ref={place} />;
}

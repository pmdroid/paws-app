import { initializeGitHubAppSetup } from "./github-app-setup";
import { useEffect, useRef } from "react";
import { readCsrfToken } from "./csrf";
import { runningCodeHost } from "./running-code-host";
import { initializeWorkspaceGitHub } from "./workspace-github";

/* Why: The app and the repositories belong to the running code host, so they show on its own plugin page and on no other. */
export function CodeHostSetupPart({ id, setup }: { id: string; setup?: boolean }) {
  const place = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const running = runningCodeHost();
    if (running?.guide.app === undefined || running.guide.id !== id) return;
    const { guide, localOwner } = running;
    const root = place.current!;
    let left = false;
    // Invariant: This part draws its own markup at once, which React refuses while it runs an effect.
    queueMicrotask(() => {
      if (left) return;
      if (setup) {
        root.dataset.setupGithub = "";
        void initializeGitHubAppSetup(
          root,
          readCsrfToken(document),
          () => {
            root.replaceChildren();
            const panel = document.createElement("div");
            panel.dataset.githubSecrets = "";
            root.append(panel);
          },
          localOwner,
        );
      } else initializeWorkspaceGitHub(root, readCsrfToken(document), guide, localOwner);
    });
    return () => {
      left = true;
      root.replaceChildren();
    };
  }, [id, setup]);
  return <div ref={place} />;
}

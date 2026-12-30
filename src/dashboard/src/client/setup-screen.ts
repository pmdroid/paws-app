import type { CodeHostGuide, CodeHostSetupGuide } from "../../../plugins";
import { errorBanner, setupStep } from "./page-states";
import { esc } from "./format";
import { renderMarkup } from "./theme";
import { initializeWorkspaceGitHub } from "./workspace-github";

function setupSteps({ steps: text }: CodeHostSetupGuide, connected: boolean): string {
  const steps = [
    setupStep({
      state: "done",
      title: "Sign in with GitHub",
      side: "You are the first admin",
    }),
    setupStep({
      state: connected ? "done" : "next",
      title: text.connect.title,
      ...(connected ? { side: "Connected" } : { hint: text.connect.hint }),
    }),
    setupStep({
      state: connected ? "next" : "todo",
      ...text.repositories,
    }),
  ];
  return `<div class="ob-track-title"><b>Workspace setup</b><span>${connected ? 2 : 1} of 3</span></div><div class="ob-meter" aria-hidden="true"><span data-done="true"></span><span data-done="${connected}"></span><span></span></div><ol role="list">${steps.join("")}</ol>`;
}

export function renderSetupScreen(
  content: HTMLElement,
  options: {
    admin: boolean;
    csrfToken: string;
    host: CodeHostGuide | undefined;
    signOut(): Promise<void>;
  },
): void {
  const signOut =
    '<div data-setup-feedback ></div><button class="btn self-start" type="button" data-setup-signout>Sign out</button>';
  const { host } = options;
  const label = esc(host?.label ?? "a code host");
  if (!options.admin || host?.app === undefined) {
    renderMarkup(
      content,
      `<section class="setup" data-setup-screen="member"><h1 class="sr-only">Waiting for your admin</h1><p class="setup-lede">An admin needs to finish setup and connect ${label}. You can check again once your workspace is ready.</p><div class="settings-buttons"><button type="button" class="btn primary" data-setup-recheck>Check again</button>${signOut}</div></section>`,
    );
    content
      .querySelector("[data-setup-recheck]")!
      .addEventListener("click", () => location.reload());
  } else {
    renderMarkup(
      content,
      `<section class="ob-flow" data-setup-screen="admin"><aside class="ob-track"><div data-setup-steps></div>${signOut}</aside><div class="ob-current"><h1 class="sr-only">Connect ${label} and choose repositories</h1><div data-setup-github></div></div></section>`,
    );
    const list = content.querySelector<HTMLElement>("[data-setup-steps]")!;
    renderMarkup(list, setupSteps(host, false));
    const connect = content.querySelector<HTMLElement>("[data-setup-github]")!;
    connect.addEventListener("paws:code-host-signed-in", () =>
      renderMarkup(list, setupSteps(host, true)),
    );
    initializeWorkspaceGitHub(connect, options.csrfToken, host);
    document.addEventListener("paws:repositories-changed", () => location.reload(), {
      once: true,
    });
  }
  const feedback = content.querySelector<HTMLElement>("[data-setup-feedback]")!;
  content.querySelector("[data-setup-signout]")!.addEventListener("click", () => {
    renderMarkup(feedback, "");
    void options.signOut().catch((error: unknown) => {
      renderMarkup(
        feedback,
        errorBanner(error instanceof Error ? error.message : "Sign-out failed."),
      );
    });
  });
}

import { LogOut } from "lucide-react";
import { icon } from "./work-pages";
import type { CodeHostGuide, CodeHostSetupGuide } from "../../../plugins";
import { errorBanner, setupStep } from "./page-states";
import { esc } from "./format";
import { renderMarkup } from "./theme";
import { initializeWorkspaceGitHub } from "./workspace-github";

function setupSteps({ label, steps: text }: CodeHostSetupGuide, connected: boolean): string {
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
      title: text.repositories.title,
    }),
  ];
  return `<div data-design-primitive><div class="ob-track-title"><b>${esc(label)} setup</b><span>${connected ? 2 : 1} of 3</span></div><div class="ob-meter" aria-hidden="true"><span data-done="true"></span><span data-done="${connected}"></span><span></span></div></div><ol role="list">${steps.join("")}</ol>`;
}

export function renderSetupScreen(
  content: HTMLElement,
  options: {
    admin: boolean;
    csrfToken: string;
    host: CodeHostGuide | undefined;
    step(step: 2 | 3): void;
    signOut(): Promise<void>;
  },
): void {
  const feedbackSlot = "<div data-setup-feedback></div>";
  const { host } = options;
  const label = esc(host?.label ?? "a code host");
  if (!options.admin || host?.app === undefined) {
    renderMarkup(
      content,
      `<section class="setup" data-setup-screen="member"><h1 class="sr-only">Waiting for your admin</h1><p class="setup-lede">An admin needs to finish setup and connect ${label}. You can check again once your workspace is ready.</p><div class="settings-buttons"><button type="button" class="btn primary" data-setup-recheck>Check again</button>${feedbackSlot}<button class="btn self-start" type="button" data-setup-signout>Sign out</button></div></section>`,
    );
    content
      .querySelector("[data-setup-recheck]")!
      .addEventListener("click", () => location.reload());
  } else {
    renderMarkup(
      content,
      `<section class="ob-flow" data-setup-screen="admin"><aside class="ob-track"><div data-design-primitive><button type="button" class="ob-back" data-setup-signout>${icon(LogOut)}Sign out</button></div>${feedbackSlot}<div data-setup-steps></div></aside><div class="ob-current settings-page"><h1 class="sr-only">Connect ${label} and choose repositories</h1><div data-design-primitive><div class="ob-forms ws-layout no-side"><div class="settings-body" data-setup-github></div></div></div></div></section>`,
    );
    const list = content.querySelector<HTMLElement>("[data-setup-steps]")!;
    const connect = content.querySelector<HTMLElement>("[data-setup-github]")!;
    const update = (choosing: boolean) => {
      if (!connect.isConnected) return;
      renderMarkup(list, setupSteps(host, choosing));
      options.step(choosing ? 3 : 2);
    };
    update(false);
    connect.addEventListener("paws:code-host-signed-in", () => update(true));
    connect.addEventListener("paws:code-host-disconnected", () => update(false));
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

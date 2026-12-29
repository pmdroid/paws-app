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
  return `<ol role="list">${steps.join("")}</ol>`;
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
      `<section class="login-panel" data-setup-screen="member"><h1>Paws is being set up</h1><p class="setup-lede">An admin is still setting up Paws. You'll be able to use it once ${label} is connected.</p>${signOut}</section>`,
    );
  } else {
    renderMarkup(
      content,
      `<section class="setup" data-setup-screen="admin"><h1>Finish setting up Paws</h1><p class="setup-lede">Connect ${label} and choose repositories before Paws can take work.</p><div data-setup-steps></div><div data-setup-github></div>${signOut}</section>`,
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

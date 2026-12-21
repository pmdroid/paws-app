import { errorBanner, setupStep, type SetupStepState } from "./page-states";
import { esc } from "./format";
import { settingsPageShown } from "./settings-loads";
import { renderMarkup } from "./theme";
import { initializeWorkspaceGitHub } from "./workspace-github";

export const TWO_ROLE_REQUIREMENT =
  "To set up Paws you need to be an admin of your Linear workspace. Paws's GitHub App must be installed on the GitHub organization or account whose repositories it will work on; installing it needs an owner of that organization. After setup, other people only need to sign in with Linear.";

const GITHUB_REQUIREMENT =
  "Paws's GitHub App must be installed on the organization or account whose repositories it will work on. Installing it needs an owner of that organization; connecting it here needs only read access to those repositories.";

function setupSteps(linear: boolean, workspace: string, connected: boolean): string {
  const github: SetupStepState = connected ? "done" : "next";
  const steps = [
    linear
      ? setupStep({
          state: "done",
          title: "Connect Linear",
          side: workspace ? `Connected as ${esc(workspace)}` : "Connected",
        })
      : setupStep({
          state: "done",
          title: "Sign in with GitHub",
          side: "You are the first admin",
        }),
    setupStep({
      state: github,
      title: "Connect the GitHub App",
      ...(connected ? { side: "Connected" } : { hint: GITHUB_REQUIREMENT }),
    }),
    setupStep({
      state: connected ? "next" : "todo",
      title: "Choose repositories",
      hint: linear
        ? "Match each repository to the Linear teams that can use it."
        : "Every member can start work on every repository you choose.",
    }),
  ];
  return `<ol role="list">${steps.join("")}</ol>`;
}

export function renderSetupScreen(
  content: HTMLElement,
  options: {
    admin: boolean;
    csrfToken: string;
    linear?: boolean;
    workspace?: string;
    signOut(): Promise<void>;
  },
): void {
  const signOut =
    '<div data-setup-feedback ></div><button class="btn self-start" type="button" data-setup-signout>Sign out</button>';
  if (!options.admin) {
    renderMarkup(
      content,
      `<section class="login-panel" data-setup-screen="member"><h1>Paws is being set up</h1><p class="setup-lede">An admin is still setting up Paws. You'll be able to use it once GitHub is connected.</p>${signOut}</section>`,
    );
  } else {
    const linear = options.linear !== false;
    const steps = (connected: boolean) => setupSteps(linear, options.workspace ?? "", connected);
    renderMarkup(
      content,
      `<section class="setup" data-setup-screen="admin"><h1>Finish setting up Paws</h1><p class="setup-lede">Connect GitHub and choose repositories before Paws can take work.</p><div data-setup-steps></div><div data-setup-github></div>${signOut}</section>`,
    );
    const list = content.querySelector<HTMLElement>("[data-setup-steps]")!;
    renderMarkup(list, steps(false));
    const github = content.querySelector<HTMLElement>("[data-setup-github]")!;
    github.addEventListener("paws:github-signed-in", () => renderMarkup(list, steps(true)));
    initializeWorkspaceGitHub(github, options.csrfToken, true, linear);
    document.addEventListener("paws:github-access-changed", () => location.reload(), {
      once: true,
    });
    settingsPageShown("integrations");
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

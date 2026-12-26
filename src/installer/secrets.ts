import { pawsPaths } from "../config";
import { setupLink } from "../onboarding";
import { GITHUB_SIGN_IN_CALLBACK } from "../workspace";

export const SETUP_LINK_HINT = "Start Paws, then run paws setup-link to get the setup link.";

export const BROWSER_SETUP_LINE =
  "GitHub, Linear and the runner VM keys are set up in the browser.";

export const GITHUB_SIGN_IN_BROWSER_SETUP_LINE =
  "GitHub and the runner VM keys are set up in the browser.";

export type SecretsStepInput = {
  home: string;
  prompter: { say(text: string): void };
  publicUrl: string | null;
  /* Invariant: Null when it is not known, so the text covers both. */
  signIn: "linear" | "github" | null;
};

export function runSecretsStep(input: SecretsStepInput): void {
  const { prompter: io } = input;
  const publicUrl = input.publicUrl?.replace(/\/+$/, "") || null;
  const link = setupLink(pawsPaths(input.home).secretsDir, publicUrl);
  io.say(`Public URL: ${publicUrl ?? "not set"}`);
  io.say(link.includes("/setup?token=") ? link : SETUP_LINK_HINT);
  io.say(input.signIn === "github" ? GITHUB_SIGN_IN_BROWSER_SETUP_LINE : BROWSER_SETUP_LINE);
  if (input.signIn === "linear") return;
  io.say(
    `GitHub sign-in callback URL: ${publicUrl ?? "<PAWS_PUBLIC_URL>"}${GITHUB_SIGN_IN_CALLBACK}`,
  );
}

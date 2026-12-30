import type { RunnerAgentSignIn } from "../runner-protocol";
import type { AgentWithSignIns } from "../plugins";

export function runnerAgentSignIns(provider: AgentWithSignIns): RunnerAgentSignIn[] {
  return [
    ...new Set(
      provider.signIns.map((m): RunnerAgentSignIn =>
        m.kind === "token" ? "oauth_token" : "central",
      ),
    ),
  ];
}

const SIGN_IN_NAMES: Record<RunnerAgentSignIn, string> = {
  central: "a browser sign-in",
  api_key: "an API key",
  oauth_token: "a setup token",
};

export function runnerAgentSignInRefusal(
  provider: AgentWithSignIns,
  signIn: RunnerAgentSignIn,
): string | null {
  const supported = runnerAgentSignIns(provider);
  if (supported.includes(signIn)) return null;
  const name = provider.label;
  const options = new Intl.ListFormat("en", { type: "disjunction" }).format(
    supported.map((mode) => SIGN_IN_NAMES[mode]),
  );
  return `${name} accounts can't sign in with ${SIGN_IN_NAMES[signIn] ?? "this sign-in method"}.${options ? ` Use ${options}.` : ""}`;
}

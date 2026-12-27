import type { RunnerAgentSignIn } from "../runner-protocol";
import type { AgentProvider } from "../plugins";

type Request = (url: string, init?: RequestInit) => Promise<Response>;

export function runnerAgentSignIns(provider: AgentProvider): RunnerAgentSignIn[] {
  return [
    ...new Set(
      provider.signIns.map((m): RunnerAgentSignIn =>
        m.kind === "api-key" ? "api_key" : m.kind === "token" ? "oauth_token" : "central",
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
  provider: AgentProvider,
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

export function fakeApiKeyProvider(accepted: Iterable<string>) {
  const keys = new Set(accepted);
  const calls: { url: string; headers: Record<string, string> }[] = [];
  let offline = false;
  const request: Request = async (url, init) => {
    calls.push({ url, headers: { ...(init?.headers as Record<string, string>) } });
    if (offline) throw new TypeError("fetch failed");
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const key = headers["x-api-key"] ?? headers.Authorization?.replace(/^Bearer /, "");
    return new Response(null, { status: key && keys.has(key) ? 200 : 401 });
  };
  return {
    calls,
    request,
    setOffline(value: boolean) {
      offline = value;
    },
  };
}

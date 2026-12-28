import { z } from "zod";
import { agentCredentialAuth, GOOGLE_AI_PLAN_FILE, readAgentCredentialSteps } from "../credentials";
import {
  accountsWithoutMethodSteps,
  agentAccountSignInMethodSteps,
  OLD_KEY_METHOD,
  setAgentAccountAuthSteps,
  setAgentAccountSignInMethodSteps,
  type Db,
} from "../db";
import type { AgentProvider } from "../plugins";
import { legacyAgent, RUNNER_AGENT_CREDENTIAL_FILES } from "../runner-protocol";

const Paths = z.array(z.object({ path: z.string() })).min(1);

export function googlePlan(providers: readonly AgentProvider[]) {
  for (const provider of providers) {
    const method = provider.signIns.find((m) => m.id === "google-ai-plan");
    if (method?.kind === "browser" && method.billing === "subscription")
      return { agent: provider.definition.name, method };
  }
  return undefined;
}

/* Invariant: Credentials stored before sign-in methods had names. The names are stored too, so they never change, and they don't depend on an installed plugin. */
const SUBSCRIPTIONS: Readonly<Record<string, string>> = {
  ".claude/paws-oauth.json": "setup-token",
  ".codex/auth.json": "device",
  ".paws/opencode-credential.json": "device",
  [GOOGLE_AI_PLAN_FILE]: "google-ai-plan",
};

export function legacySignInMethod(agent: string, files: { path: string }[]) {
  const path = files[0]?.path;
  if (files.length !== 1 || !path || !legacyAgent(agent)) return undefined;
  if (!RUNNER_AGENT_CREDENTIAL_FILES[agent].includes(path)) return undefined;
  return SUBSCRIPTIONS[path];
}

export async function backfillAgentSignIns(
  store: Db,
  secretsDir: string,
  resolve: (agent: string) => AgentProvider,
) {
  for (const row of await store.run(accountsWithoutMethodSteps)) {
    const { id, agent } = row;
    await store.transaction(function* (q) {
      let files: { path: string }[];
      try {
        const stored = yield* readAgentCredentialSteps(q, secretsDir, id, true);
        if (!stored?.blob || stored.agent !== agent) return;
        files = Paths.parse(JSON.parse(stored.blob));
      } catch {
        // Why: An unreadable credential should not prevent other accounts from starting.
        return;
      }
      if ((yield* agentAccountSignInMethodSteps(q, id)) !== null) return;
      const auth = agentCredentialAuth(files);
      if ((row.auth && row.auth !== auth) || (!row.owner && auth !== "api_key")) return;
      // Why: Nothing uses a key from before providers, and it must never count as a plan sign-in. That needs no running plugin.
      if (auth === "api_key") {
        yield* setAgentAccountAuthSteps(q, id, auth);
        yield* setAgentAccountSignInMethodSteps(q, id, OLD_KEY_METHOD);
        return;
      }
      let provider: AgentProvider;
      try {
        provider = resolve(agent);
      } catch {
        return;
      }
      // Why: A provider's current default may differ from the method that wrote an older credential.
      const candidates = provider.signIns;
      const signInMethod = legacyAgent(agent)
        ? legacySignInMethod(agent, files)
        : candidates.length === 1
          ? candidates[0]?.id
          : undefined;
      if (!signInMethod || !candidates.some((m) => m.id === signInMethod)) return;
      yield* setAgentAccountAuthSteps(q, id, auth);
      yield* setAgentAccountSignInMethodSteps(q, id, signInMethod);
    });
  }
}

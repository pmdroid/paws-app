import { agentCredentialAuth, GOOGLE_AI_PLAN_FILE, readAgentCredentialSteps } from "../credentials";
import {
  accountsWithoutMethodSteps,
  agentAccountSignInMethodSteps,
  setAgentAccountAuthSteps,
  setAgentAccountSignInMethodSteps,
  type Db,
} from "../db";
import { builtinAgentProviders, type AgentProvider } from "../plugins";
import { legacyAgent, RUNNER_AGENT_CREDENTIAL_FILES } from "../runner-protocol";

const builtins = builtinAgentProviders();

export function googlePlan(providers: readonly AgentProvider[] = builtins) {
  for (const provider of providers) {
    const method = provider.signIns.find((m) => m.id === "google-ai-plan");
    if (method?.kind === "browser" && method.billing === "subscription")
      return { agent: provider.definition.name, method };
  }
  return undefined;
}

export function legacySignInMethod(agent: string, files: { path: string }[]) {
  const provider = builtins.find((p) => p.definition.name === agent);
  if (
    !provider ||
    !legacyAgent(agent) ||
    !files.length ||
    !files.every((file) => RUNNER_AGENT_CREDENTIAL_FILES[agent].includes(file.path))
  )
    return undefined;
  return files.some((file) => file.path === GOOGLE_AI_PLAN_FILE)
    ? googlePlan([provider])?.method.id
    : provider.defaultSignIn[agentCredentialAuth(files)];
}

export async function backfillAgentSignIns(
  store: Db,
  secretsDir: string,
  resolve: (agent: string) => AgentProvider,
) {
  for (const row of await store.run(accountsWithoutMethodSteps)) {
    const { id, agent } = row;
    let provider: AgentProvider;
    try {
      provider = resolve(agent);
    } catch {
      continue;
    }
    await store.transaction(function* (q) {
      let stored;
      try {
        stored = yield* readAgentCredentialSteps(q, secretsDir, id, true);
      } catch {
        // Why: An unreadable credential should not prevent other accounts from starting.
        return;
      }
      if (
        !stored?.blob ||
        stored.agent !== agent ||
        (yield* agentAccountSignInMethodSteps(q, id)) !== null
      )
        return;
      let files: { path: string }[];
      try {
        files = JSON.parse(stored.blob);
        if (
          !Array.isArray(files) ||
          !files.length ||
          !files.every((file) => typeof file?.path === "string")
        )
          return;
      } catch {
        return;
      }
      const auth = agentCredentialAuth(files);
      if ((row.auth && row.auth !== auth) || (!row.owner && auth !== "api_key")) return;
      // Why: A provider's current default may differ from the method that wrote an older credential.
      const candidates = provider.signIns.filter((m) => m.billing === auth);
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

import { readAgentCredentialSteps } from "../credentials";
import {
  accountsWithoutRenewalSteps,
  agentAuthFailureSteps,
  readAgentAuthSteps,
  writeAgentAuthSteps,
  type Db,
  type Q,
} from "../db";
import type { AgentProvider } from "../plugins";
import { runnerSignIn } from "./devices";

/* Why: Paws can't renew the sign-in that Claude Code got in a browser. The stored sign-in stays, and the account shows that it needs a new one. */
export function* expireSignInSteps(q: Q, id: string, version: number) {
  if (yield* agentAuthFailureSteps(q, id)) return;
  yield* writeAgentAuthSteps(
    q,
    id,
    JSON.stringify({ health: "auth-expired", version, failures: 1 }),
  );
}

/* Why: A runner renewed these sign-ins before Paws did. Paws takes over those that it can renew. The others work until their access ends. */
export async function takeOverSignIns(
  store: Db,
  secretsDir: string,
  providers: readonly AgentProvider[],
  now: () => number,
) {
  for (const { id, agent, signInMethod } of await store.run(accountsWithoutRenewalSteps))
    await store.transaction(function* (q) {
      let version: number;
      let signIn: ReturnType<typeof runnerSignIn>;
      try {
        const stored = yield* readAgentCredentialSteps(q, secretsDir, id, true);
        if (!stored?.blob || stored.agent !== agent) return;
        signIn = runnerSignIn(providers, agent, stored.blob, signInMethod);
        ({ version } = stored);
      } catch {
        // Why: An unreadable credential should not prevent other accounts from working.
        return;
      }
      const { expiresAt, renewable } = signIn;
      if (expiresAt === null) return;
      if (!renewable) {
        if (expiresAt <= now() + 60_000) yield* expireSignInSteps(q, id, version);
        return;
      }
      if (yield* readAgentAuthSteps(q, id)) return;
      const state = { state: "signed-in", nextPoll: 0, expiresAt, failures: 0, retryAt: 0 };
      yield* writeAgentAuthSteps(q, id, JSON.stringify({ ...state, health: "ok", version }));
    });
}

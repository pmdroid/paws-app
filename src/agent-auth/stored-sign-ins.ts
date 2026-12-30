import { agentAuthFailureSteps, writeAgentAuthSteps, type Q } from "../db";

/* Why: Paws can't renew a sign-in that the agent itself got in a browser. The stored sign-in stays, and the account shows that it needs a new one. */
export function* expireSignInSteps(q: Q, id: string, version: number) {
  if (yield* agentAuthFailureSteps(q, id)) return;
  yield* writeAgentAuthSteps(
    q,
    id,
    JSON.stringify({ health: "auth-expired", version, failures: 1 }),
  );
}

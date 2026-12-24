import {
  memberVmForMemberSteps,
  onboardingAccountStatesSteps,
  signedInAgentsSteps,
  type Db,
} from "./db";
import { issueVmAllowanceSteps } from "./issue-vm";
import type { OnboardingAgent, OnboardingReadinessReader } from "./workspace";

const AGENTS = ["claude", "codex"] as const;

export function createOnboardingReadiness(store: Db): OnboardingReadinessReader {
  return ({ workspaceId, userId, now }) =>
    store.run(function* (q) {
      const bound = [...(yield* onboardingAccountStatesSteps(q, workspaceId, userId)).values()];
      const signedIn = yield* signedInAgentsSteps(q, workspaceId, userId, AGENTS);
      // Why: An account binds to an issue VM only once that VM starts, so a sign-in with no binding is connected too.
      const agentState = (agent: (typeof AGENTS)[number]): OnboardingAgent => {
        const states = bound.map((agents) => agents[agent]);
        if (states.includes("connected")) return "connected";
        if (states.includes("expired")) return "expired";
        return signedIn.has(agent) ? "connected" : "waiting";
      };
      const allowance = yield* issueVmAllowanceSteps(q, {
        workspaceId,
        memberUserId: userId,
        at: now,
      });
      return {
        runner: { state: allowance > 0 ? ("issue-vm" as const) : ("needed" as const) },
        agents: { claude: agentState("claude"), codex: agentState("codex") },
        memberVm: (yield* memberVmForMemberSteps(q, workspaceId, userId)) !== null,
      };
    });
}

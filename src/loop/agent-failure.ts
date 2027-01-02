import type { RunAgentResult } from "../acp";

/* Why: What Paws does when the agent answered a turn with an error. "retry" tries again later. "fail" ends the work, because the same turn gets the same answer. Anything else is handled where the turn's other results are. */
export function afterAgentFailure(
  failure: RunAgentResult["agentFailure"],
): "retry" | "fail" | null {
  switch (failure?.kind) {
    case "usage_limit":
    case "provider":
    case "model_missing":
    case "unknown":
      return "retry";
    case "context_too_long":
    case "refusal":
      return "fail";
    // Why: The result's `authRequired` and the placement of the turn deal with these two.
    case "signed_out":
    case "model_not_listed":
    case undefined:
      return null;
    default:
      return failure satisfies never;
  }
}

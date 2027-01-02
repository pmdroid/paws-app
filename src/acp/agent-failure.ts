import { agentRunner } from "../plugins";
import type { RunnerResult } from "../runner-protocol";
import { isAuthRequired } from "./auth";

type Failure = NonNullable<RunnerResult["agentFailure"]>;

// Why: JSON-RPC's code for a request that broke inside the agent. With any other unknown code the agent refused what Paws sent, and another try gets the same answer.
const INTERNAL_ERROR = -32603;

export class ModelNotListed extends Error {
  override readonly name = "ModelNotListed";
  constructor(readonly model: string) {
    super(`Agent does not advertise model ${model}`);
  }
}

/* Invariant: Nothing else in Paws decides what an agent's error means. Without a code the agent didn't answer, so only words that its plugin knows make a kind. */
export function agentFailureOf(
  agent: string,
  error: unknown,
  message = error instanceof Error ? error.message : String(error),
): Failure | undefined {
  if (error instanceof ModelNotListed) return { kind: "model_not_listed", model: error.model };
  if (isAuthRequired(error)) return { kind: "signed_out" };
  const { code, data } = (error ?? {}) as { code?: unknown; data?: unknown };
  const failure: Failure = agentRunner(agent)?.failureOf({
    code: typeof code === "number" ? code : null,
    data: typeof data === "object" && data !== null ? { ...data } : {},
    message,
    now: Date.now(),
  }) ?? { kind: "unknown" };
  return failure.kind === "unknown" && code !== INTERNAL_ERROR ? undefined : failure;
}

import { expect, test } from "bun:test";
import { agentFailureOf, ModelNotListed } from "./agent-failure";

const answer = (code: number, message: string, data?: unknown) =>
  Object.assign(new Error(message), { code, ...(data === undefined ? {} : { data }) });
const UNSEEN = "Zzyzx";

test.each(["claude", "codex"])(
  "%s's own code for a spent plan is a usage limit in any words",
  (agent) => {
    expect(agentFailureOf(agent, answer(-32003, UNSEEN))).toEqual({ kind: "usage_limit" });
  },
);

test("the protocol's sign-in code means signed out for every agent", () => {
  for (const agent of ["claude", "codex", "opencode", "acme-agent"])
    expect(agentFailureOf(agent, answer(-32000, UNSEEN))).toEqual({ kind: "signed_out" });
});

test("a model that the agent doesn't list keeps its name", () => {
  expect(agentFailureOf("acme-agent", new ModelNotListed("acme-1"))).toEqual({
    kind: "model_not_listed",
    model: "acme-1",
  });
});

test("an agent without a runner side has unknown failures, whatever it says", () => {
  for (const message of [UNSEEN, "You've hit your usage limit.", "overloaded_error"])
    expect(agentFailureOf("acme-agent", answer(-32603, message))).toEqual({ kind: "unknown" });
});

test("only an error inside the agent is an unknown failure of the agent", () => {
  for (const agent of ["claude", "codex", "opencode", "acme-agent"]) {
    expect(agentFailureOf(agent, answer(-32603, UNSEEN))).toEqual({ kind: "unknown" });
    // Why: The agent refused the request that Paws sent, so Paws itself has to change something.
    expect(agentFailureOf(agent, answer(-32602, UNSEEN))).toBeUndefined();
    expect(agentFailureOf(agent, new Error(UNSEEN))).toBeUndefined();
    expect(agentFailureOf(agent, null)).toBeUndefined();
  }
});

test("error data that isn't an object is read as none", () => {
  for (const data of ["usageLimitExceeded", null, 7])
    expect(agentFailureOf("codex", answer(-32603, UNSEEN, data))).toEqual({ kind: "unknown" });
});

import { expect, test } from "bun:test";
import { afterAgentFailure } from "./agent-failure";

test("each kind of agent failure has one reaction", () => {
  const after = {
    usage_limit: "retry",
    provider: "retry",
    model_missing: "retry",
    unknown: "retry",
    context_too_long: "fail",
    refusal: "fail",
    signed_out: null,
  } as const;
  for (const [kind, reaction] of Object.entries(after))
    expect(afterAgentFailure({ kind: kind as keyof typeof after })).toBe(reaction);
  expect(afterAgentFailure({ kind: "model_not_listed", model: "acme-1" })).toBeNull();
  expect(afterAgentFailure(undefined)).toBeNull();
});

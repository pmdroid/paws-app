import { expect, test } from "bun:test";
import { checkAgentDefaults } from "./agent-fleet";

test("an OpenRouter OpenCode default needs only an OpenCode runner, not a probe listing it", () => {
  const runner = { name: "r1", agent: "opencode", models: ["opencode-go/x"], catalogAt: 1 };
  const fleet = { runners: [runner], waitingReviews: [] };
  const defaults = (model: string) => ({
    implementer: { agent: "opencode" as const, model },
    reviewer: { agent: "opencode" as const, model: null },
  });
  expect(checkAgentDefaults(defaults("openrouter/qwen/qwen3-coder"), fleet, 1).refusals).toEqual(
    [],
  );
  expect(checkAgentDefaults(defaults("other/model"), fleet, 1).refusals).toEqual([
    "No runner offers opencode other/model for the implementer.",
  ]);
});

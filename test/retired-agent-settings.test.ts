import { expect, test } from "bun:test";
import { SETTINGS_CONVERSION } from "../src/config";

const { upgrade } = SETTINGS_CONVERSION;

test("the startup upgrade drops stored reviewer fallback and helper defaults and the handover context", () => {
  const presets = { Quick: { implementer: { agent: "claude" }, reviewer: { agent: "codex" } } };
  expect(
    upgrade({
      agents: {
        failover_context: "full",
        presets,
        defaults: { reviewer_fallback: { agent: "claude" }, helper: { agent: "codex" } },
      },
      findings: { grouping_time: "07:00" },
    }),
  ).toEqual({
    agents: { presets },
    findings: { grouping_time: "07:00" },
  });
  expect(upgrade({ agents: { defaults: { helper: { agent: "codex" } } } })).toEqual({});
  expect(
    upgrade({ agents: { defaults: { helper: { agent: "codex" }, other: { agent: "claude" } } } }),
  ).toEqual({ agents: { defaults: { other: { agent: "claude" } } } });
  expect(
    upgrade({ agents: { failover_context: "note", allowed: { agents: ["claude"] } } }),
  ).toEqual({});
  const untouched = { agents: { presets } };
  expect(upgrade(untouched)).toEqual(untouched);
});

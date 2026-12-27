import { expect, test } from "bun:test";
import { configFromSections, resolveTimeLimits, SETTINGS_CONVERSION } from "../src/config";
import { parseRepositoryConfig } from "../src/repository-config";

const { upgrade } = SETTINGS_CONVERSION;

const preset = {
  implementer: { agent: "claude", model: "opus", fast: true },
  reviewer: { agent: "codex", model: "review" },
};

const stored = {
  time_limits: { implementation_minutes: 90, fixes_minutes: 60, closeout_minutes: 30 },
  experimental: { pr_label_tool: true, move_stored_sessions: true, plugin_system: true },
  agents: {
    failover_context: "full",
    allowed: { agents: ["claude", "codex"], models: { claude: ["opus"] } },
    presets: { Quick: preset },
  },
};

test("saved fix and Closeout limits, fast mode, the allowed list, the handover context, the free-runner switch and the plugin switch still load", () => {
  const config = configFromSections(stored);
  expect(resolveTimeLimits(config, 1)).toEqual({
    implementation: 90 * 60_000,
    fixes: 0,
    closeout: 0,
  });
  expect(config.agentSettings).toEqual({
    defaults: config.deploymentDefaults.profiles,
    presets: {
      Quick: {
        implementer: { agent: "claude", model: "opus" },
        reviewer: { agent: "codex", model: "review" },
      },
    },
  });
});

test("the startup upgrade drops them once and keeps everything else", () => {
  const upgraded = upgrade(stored);
  expect(upgraded).toEqual({
    time_limits: { implementation_minutes: 90 },
    experimental: { pr_label_tool: true },
    agents: {
      presets: {
        Quick: {
          implementer: { agent: "claude", model: "opus" },
          reviewer: { agent: "codex", model: "review" },
        },
      },
    },
  });
  expect(upgrade(upgraded)).toEqual(upgraded);
  expect(
    upgrade({ time_limits: { fixes_minutes: 60 }, experimental: { plugin_system: false } }),
  ).toEqual({});
});

test("a repository file that still sets fast loads, and the value is dropped", () => {
  const file = parseRepositoryConfig(`version: 1
agents:
  implementer: { agent: codex, model: gpt-6.2-sol, effort: high, fast: true }
  reviewer_fallback: { agent: claude, fast: false }
`);
  expect(file.error).toBeUndefined();
  expect(file.agents).toEqual({
    implementer: { agent: "codex", model: "gpt-6.2-sol", effort: "high" },
    reviewer_fallback: { agent: "claude", model: null },
  });
});

import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  loadEnv,
  loadSettings,
  parseAgentSettings,
  readAgentSettings,
  resolveAgentProfiles,
  useMemorySettings,
  writeAgentSettings,
  type AgentSettings,
} from "../src/config";
import { readConfigText } from "./saved-settings";
import { tempHome } from "./helpers";

const settings: AgentSettings = {
  defaults: {
    implementer: { agent: "claude", model: "claude-sonnet-4-5" },
    reviewer: { agent: "codex", model: null },
  },
};

describe("agent settings config", () => {
  test("reads role effort from the environment", async () => {
    const path = tempHome();
    useMemorySettings(path);
    const next: AgentSettings = {
      defaults: {
        implementer: { ...settings.defaults.implementer, effort: "high" },
        reviewer: { agent: "codex", model: "another-model", effort: "xhigh" },
      },
    };
    const env = loadEnv({
      PAWS_DEFAULT_IMPLEMENTER_AGENT: "claude",
      PAWS_DEFAULT_IMPLEMENTER_MODEL: "claude-sonnet-4-5",
      PAWS_DEFAULT_IMPLEMENTER_EFFORT: "high",
      PAWS_DEFAULT_REVIEWER_AGENT: "codex",
      PAWS_DEFAULT_REVIEWER_MODEL: "another-model",
      PAWS_DEFAULT_REVIEWER_EFFORT: "xhigh",
    });
    expect(readAgentSettings(loadSettings(path, env.defaults))).toEqual(next);
    expect(resolveAgentProfiles(loadSettings(path, env.defaults)).reviewer.effort).toBe("xhigh");
    expect(() =>
      parseAgentSettings({
        ...next,
        defaults: {
          ...next.defaults,
          implementer: { ...next.defaults.implementer, effort: "bad\neffort" },
        },
      }),
    ).toThrow();
    expect(() =>
      parseAgentSettings({
        ...next,
        defaults: {
          implementer: { agent: "codex", model: null, effort: "low" },
          reviewer: { agent: "codex", model: null, effort: "high" },
        },
      }),
    ).toThrow(/different/);
  });
  test("invalid deployment defaults name the variables", () => {
    for (const [variable, value] of Object.entries({
      PAWS_DEFAULT_CI_FIX_ATTEMPTS: "11",
      PAWS_DEFAULT_REVIEWER_AGENT: "unknown",
      PAWS_DEFAULT_IMPLEMENTER_MODEL: "opus",
    }))
      expect(() => loadEnv({ [variable]: value })).toThrow(variable);
    expect(() => loadEnv({ PAWS_DEFAULT_IMPLEMENTER_AGENT: "codex" })).toThrow(
      "PAWS_DEFAULT_IMPLEMENTER_AGENT",
    );
    expect(() =>
      loadEnv({
        PAWS_DEFAULT_IMPLEMENTER_AGENT: "claude",
        PAWS_DEFAULT_IMPLEMENTER_EFFORT: "unknown",
      }),
    ).toThrow("PAWS_DEFAULT_IMPLEMENTER_EFFORT");
    const config = loadSettings(tempHome(), loadEnv({}).defaults);
    expect(resolveAgentProfiles(config).reviewer).toEqual({
      agent: "codex",
      model: null,
    });
  });

  test("keeps legacy values without applying them", async () => {
    const path = tempHome();
    useMemorySettings(path, '[agents]\nimplementer = "grok"\n');
    await writeAgentSettings(path, settings);
    const text = readConfigText(path);
    expect(Bun.TOML.parse(text)).toMatchObject({ agents: { implementer: "grok" } });
    const config = loadSettings(path);
    expect(readAgentSettings(config).defaults.implementer).toEqual({
      agent: "claude",
      model: null,
    });
    await writeAgentSettings(path, settings);
    expect(Bun.TOML.parse(readConfigText(path))).toEqual(Bun.TOML.parse(text));
  });

  test("validates model values and reviewer independence before writing", async () => {
    expect(() => parseAgentSettings({ ...settings, executable: "/tmp/evil" })).toThrow();
    expect(() => parseAgentSettings({ ...settings, projects: [] })).toThrow();
    expect(() =>
      parseAgentSettings({ defaults: { ...settings.defaults, accounts: ["work"] } }),
    ).toThrow();
    const same = { agent: "codex", model: null };
    const invalid = {
      defaults: { implementer: same, reviewer: same },
    } as AgentSettings;
    const path = tempHome();
    useMemorySettings(path, '[agents]\nimplementer = "grok"\n');
    await expect(writeAgentSettings(path, invalid)).rejects.toThrow(/different/);
    expect(readConfigText(path)).toBe('[agents]\nimplementer = "grok"\n');
    expect(() =>
      parseAgentSettings({
        ...settings,
        defaults: { ...settings.defaults, implementer: { agent: "claude", model: "bad\nmodel" } },
      }),
    ).toThrow();
  });

  test("allows different explicit models on one provider", () => {
    const parsed = parseAgentSettings({
      defaults: {
        implementer: { agent: "codex", model: "model-a" },
        reviewer: { agent: "codex", model: "model-b" },
      },
    });
    expect(parsed.defaults.reviewer.model).toBe("model-b");
  });

  test("saves the implementer's profile as fallback and rejects the reviewer's agent", async () => {
    const path = tempHome();
    useMemorySettings(path);
    const next: AgentSettings = {
      defaults: {
        implementer: { agent: "claude", model: "opus" },
        reviewer: { agent: "codex", model: "gpt-6.2-sol" },
        reviewerFallback: { agent: "claude", model: "opus" },
      },
    };
    await writeAgentSettings(path, next);
    expect(readConfigText(path)).toContain(
      '[agents.defaults.reviewer_fallback]\nagent = "claude"\nmodel = "opus"',
    );
    expect(readAgentSettings(loadSettings(path)).defaults.reviewerFallback).toEqual(
      next.defaults.reviewerFallback,
    );

    expect(() =>
      parseAgentSettings({
        ...next,
        defaults: { ...next.defaults, reviewerFallback: { agent: "codex", model: "gpt-6-sol" } },
      }),
    ).toThrow("The reviewer fallback must use a different agent than the reviewer");
    expect(resolveAgentProfiles(loadSettings(join(tempHome(), "none.toml")))).not.toHaveProperty(
      "reviewerFallback",
    );
  });
});

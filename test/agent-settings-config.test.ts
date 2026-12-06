import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  emptyConfigFile,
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
  test("persists role effort", async () => {
    const path = tempHome();
    useMemorySettings(path);
    const next: AgentSettings = {
      defaults: {
        implementer: { ...settings.defaults.implementer, effort: "high" },
        reviewer: { agent: "codex", model: "another-model", effort: "xhigh" },
      },
    };
    await writeAgentSettings(path, next);
    expect(readAgentSettings(loadSettings(path))).toEqual(next);
    expect(resolveAgentProfiles(loadSettings(path)).reviewer.effort).toBe("xhigh");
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
  test("legacy implementer remains the default and reviewer inherits Codex", () => {
    const config = emptyConfigFile();
    config.agents.implementer = "grok";
    expect(readAgentSettings(config).defaults.implementer).toEqual({ agent: "grok", model: null });
    expect(resolveAgentProfiles(config).reviewer).toEqual({
      agent: "codex",
      model: null,
    });
  });

  test("writes valid TOML and saves the same settings again", async () => {
    const path = tempHome();
    useMemorySettings(path, '[agents]\nimplementer = "grok"\n');
    await writeAgentSettings(path, settings);
    const text = readConfigText(path);
    expect(Bun.TOML.parse(text)).toMatchObject({ agents: { implementer: "claude" } });
    const config = loadSettings(path);
    expect(readAgentSettings(config)).toEqual(settings);
    expect(resolveAgentProfiles(config)).toEqual(settings.defaults);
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
    expect(readAgentSettings(loadSettings(path))).toEqual(next);
    expect(resolveAgentProfiles(loadSettings(path)).reviewerFallback).toEqual(
      next.defaults.implementer,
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

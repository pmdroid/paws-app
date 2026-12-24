import { describe, expect, test } from "bun:test";
import {
  loadEnv,
  ignoredAgentDefaults,
  readSettingSections,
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
        reviewerFallback: { agent: "claude", model: "opus", effort: "medium" },
        helper: { agent: "opencode", model: "helper", effort: "low" },
      },
    };
    const env = loadEnv({
      PAWS_DEFAULT_IMPLEMENTER_AGENT: "claude",
      PAWS_DEFAULT_IMPLEMENTER_MODEL: "claude-sonnet-4-5",
      PAWS_DEFAULT_IMPLEMENTER_EFFORT: "high",
      PAWS_DEFAULT_REVIEWER_AGENT: "codex",
      PAWS_DEFAULT_REVIEWER_MODEL: "another-model",
      PAWS_DEFAULT_REVIEWER_EFFORT: "xhigh",
      PAWS_DEFAULT_REVIEWER_FALLBACK_AGENT: "claude",
      PAWS_DEFAULT_REVIEWER_FALLBACK_MODEL: "opus",
      PAWS_DEFAULT_REVIEWER_FALLBACK_EFFORT: "medium",
      PAWS_DEFAULT_HELPER_AGENT: "opencode",
      PAWS_DEFAULT_HELPER_MODEL: "helper",
      PAWS_DEFAULT_HELPER_EFFORT: "low",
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
      PAWS_DEFAULT_REVIEWER_FALLBACK_MODEL: "opus",
      PAWS_DEFAULT_HELPER_MODEL: "helper",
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
    for (const agent of ["opencode", "codex"])
      expect(() => loadEnv({ PAWS_DEFAULT_REVIEWER_FALLBACK_AGENT: agent })).toThrow(
        "PAWS_DEFAULT_REVIEWER_FALLBACK_AGENT",
      );
    expect(() =>
      loadEnv({ PAWS_DEFAULT_HELPER_AGENT: "claude", PAWS_DEFAULT_HELPER_EFFORT: "ultra" }),
    ).toThrow("PAWS_DEFAULT_HELPER_EFFORT");
    expect(
      loadEnv({
        PAWS_DEFAULT_REVIEWER_AGENT: "codex",
        PAWS_DEFAULT_REVIEWER_MODEL: "gpt-6.3-astra",
        PAWS_DEFAULT_REVIEWER_EFFORT: "persistent",
      }).defaults.profiles.reviewer,
    ).toEqual({ agent: "codex", model: "gpt-6.3-astra", effort: "persistent" });
    expect(() =>
      loadEnv({
        PAWS_DEFAULT_IMPLEMENTER_AGENT: "claude",
        PAWS_DEFAULT_IMPLEMENTER_EFFORT: "persistent",
      }),
    ).toThrow("PAWS_DEFAULT_IMPLEMENTER_EFFORT");
    const config = loadSettings(tempHome(), loadEnv({}).defaults);
    expect(resolveAgentProfiles(config).reviewer).toEqual({
      agent: "codex",
      model: null,
    });
  });

  test("clears a retired Grok default on save", async () => {
    const path = tempHome();
    useMemorySettings(path, '[agents]\nimplementer = "grok"\n');
    await writeAgentSettings(path, settings);
    const text = readConfigText(path);
    expect(text).not.toContain("grok");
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
  test("reports and ignores retired defaults and preserves other legacy settings", async () => {
    const path = tempHome();
    const env = loadEnv({ PAWS_DEFAULT_HELPER_AGENT: "claude" });
    const legacy =
      '[agents.defaults]\nreviewer_fallback = { agent = "grok", model = "old-review", effort = "invalid!" }\nhelper = { agent = "codex", model = "old-helper" }\n';
    useMemorySettings(path, legacy, env.defaults);
    expect(ignoredAgentDefaults(readSettingSections(path)["agents"])).toBe(
      'Ignored saved agent defaults agents.defaults.reviewer_fallback=["grok","old-review"], agents.defaults.helper=["codex","old-helper"]',
    );
    expect(resolveAgentProfiles(loadSettings(path))).toEqual(env.defaults.profiles);
  });
});

test("retired Grok settings use defaults until saved and new settings reject Grok", async () => {
  const path = tempHome();
  const env = loadEnv({
    PAWS_DEFAULT_IMPLEMENTER_AGENT: "grok",
    PAWS_DEFAULT_REVIEWER_AGENT: "grok",
    PAWS_DEFAULT_REVIEWER_FALLBACK_AGENT: "grok",
  });
  expect(env.defaults.profiles).toEqual({
    implementer: { agent: "claude", model: null },
    reviewer: { agent: "codex", model: null },
  });
  const stored = useMemorySettings(
    path,
    '[agents.presets.old]\nimplementer = { agent = "grok" }\nreviewer = { agent = "codex" }\n',
  );
  try {
    const config = readAgentSettings(loadSettings(path));
    expect(config.retiredAgent).toBe(true);
    expect(config.presets?.old).toEqual(env.defaults.profiles);
    await writeAgentSettings(path, { defaults: config.defaults, presets: config.presets });
    expect(readAgentSettings(loadSettings(path)).retiredAgent).toBeUndefined();
    expect(() =>
      parseAgentSettings({
        defaults: { ...config.defaults, implementer: { agent: "grok", model: null } },
      }),
    ).toThrow();
  } finally {
    stored.release();
  }
});

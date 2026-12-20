import { expect, test } from "bun:test";
import {
  agentsSection,
  parseAgentSettings,
  parseAgentSettingsSection,
  resolveAgentProfiles,
} from "./agents";
import { configFromSections, parseConfigToml } from "./file";

const settings = {
  defaults: {
    implementer: { agent: "claude", model: "default" },
    reviewer: { agent: "codex", model: "review" },
    reviewerFallback: { agent: "claude", model: "fallback" },
  },
  presets: {
    Opus: {
      implementer: { agent: "claude", model: "opus", effort: "high" },
      reviewer: { agent: "codex", model: "review" },
    },
    Codex: {
      implementer: { agent: "codex", model: "sol" },
      reviewer: { agent: "claude", model: "sonnet" },
    },
  },
} as const;
const input = () => parseAgentSettings(settings);
const config = () =>
  configFromSections(
    { agents: agentsSection(undefined, input()) },
    { profiles: input().defaults, ciFixAttempts: 3 },
  );

test("presets round trip with both roles and replace old preset sections", () => {
  const section = agentsSection(undefined, input());
  expect(Object.keys(section["presets"] as object)).toEqual(["Opus", "Codex"]);
  expect(parseAgentSettingsSection(section, input().defaults)).toEqual(input());
  expect(parseAgentSettingsSection(agentsSection(section, input()), input().defaults)).toEqual(
    input(),
  );
});

test("a saved preset's retired fast key loads and is dropped", () => {
  const section = agentsSection(undefined, input());
  const presets = section["presets"] as Record<string, { implementer: object }>;
  presets["Opus"]!.implementer = { ...presets["Opus"]!.implementer, fast: true };
  expect(parseAgentSettingsSection(section, input().defaults)).toEqual(input());
  expect(() =>
    parseAgentSettings({
      ...settings,
      presets: {
        X: { ...settings.presets.Opus, implementer: { agent: "codex", model: null, fast: true } },
      },
    }),
  ).toThrow();
});

test("resolved profiles are the defaults, with the fallback kept apart from the reviewer", () => {
  expect(resolveAgentProfiles(config())).toEqual(settings.defaults);
  const cfg = config();
  cfg.agentSettings!.defaults.reviewerFallback = cfg.agentSettings!.defaults.reviewer;
  expect(resolveAgentProfiles(cfg).reviewerFallback).toBeUndefined();
});

test("a preset whose two roles match is refused with its name", () => {
  const same = { agent: "claude", model: "opus" } as const;
  expect(() =>
    parseAgentSettings({ ...settings, presets: { Twin: { implementer: same, reviewer: same } } }),
  ).toThrow("Preset Twin: Implementer and reviewer must use different agents or different models");
  expect(() =>
    parseConfigToml(
      '[agents.defaults.implementer]\nagent = "claude"\n[agents.defaults.reviewer]\nagent = "codex"\n[agents.presets.Twin.implementer]\nagent = "codex"\n[agents.presets.Twin.reviewer]\nagent = "codex"\n',
    ),
  ).toThrow("Preset Twin");
});

test("preset names and profiles are validated, including duplicates after trimming", () => {
  for (const name of ["", " ", "x".repeat(41), "bad/name"]) {
    expect(() =>
      parseAgentSettings({ ...settings, presets: { [name]: settings.presets.Opus } }),
    ).toThrow();
  }
  for (const name of ["opus", " Opus "]) {
    expect(() =>
      parseAgentSettings({
        ...settings,
        presets: { ...settings.presets, [name]: settings.presets.Opus },
      }),
    ).toThrow("Duplicate preset");
  }
  expect(() =>
    parseAgentSettings({
      ...settings,
      presets: { Bad: { ...settings.presets.Opus, implementer: { agent: "unknown", model: "x" } } },
    }),
  ).toThrow();
});

import { expect, test } from "bun:test";
import {
  agentPresetsSchema,
  agentProfileSchema,
  presetNamed,
  profilesProblem,
  type AgentProfile,
  type AgentProfiles,
} from "./agents";
import { loadEnv } from "./env";

const opus: AgentProfiles = {
  implementer: { agent: "claude", model: "opus", effort: "high" },
  reviewer: { agent: "codex", model: "review" },
};

test("a profile takes any agent, model and effort, and drops the retired fast key", () => {
  expect(agentProfileSchema.parse({ agent: "sample-agent" })).toEqual({
    agent: "sample-agent",
    model: null,
  } as object as AgentProfile);
  expect(agentProfileSchema.parse({ ...opus.implementer, fast: true })).toEqual(opus.implementer);
  const routed = { agent: "opencode", provider: "open-router2", model: "maker/one" } as const;
  expect(agentProfileSchema.parse(routed)).toEqual(routed);
  for (const wrong of [
    { agent: "claude", model: "bad\nmodel" },
    { agent: "claude", model: "two words" },
    { agent: "claude", effort: "bad\neffort" },
    { agent: "claude", executable: "/tmp/evil" },
    { model: "opus" },
    { agent: "claude", provider: "" },
    { agent: "claude", provider: null },
    { agent: "claude", provider: "Two words" },
  ])
    expect(agentProfileSchema.safeParse(wrong).success).toBe(false);
});

test("the implementer and the reviewer must differ, and Paws must have a review path", () => {
  const sol: AgentProfile = { agent: "codex", model: "sol" };
  const sample = { agent: "sample-agent", model: null } as object as AgentProfile;
  expect(profilesProblem({ implementer: sol, reviewer: { ...sol, model: "astra" } })).toBe(
    undefined,
  );
  expect(profilesProblem({ implementer: sol, reviewer: { ...sol, effort: "high" } })).toContain(
    "must use different models",
  );
  expect(
    profilesProblem({
      implementer: { agent: "opencode", model: "openai/gpt-6.2-sol" },
      reviewer: { agent: "codex", model: "gpt-6.2-sol" },
    }),
  ).toContain("must use different models");
  const unnamed = (agent: "claude" | "codex"): AgentProfile => ({ agent, model: null });
  expect(profilesProblem({ implementer: unnamed("codex"), reviewer: unnamed("codex") })).toContain(
    "must use different models",
  );
  expect(profilesProblem({ implementer: unnamed("claude"), reviewer: unnamed("codex") })).toBe(
    undefined,
  );
  expect(profilesProblem({ implementer: unnamed("codex"), reviewer: sol })).toBe(undefined);
  expect(profilesProblem({ implementer: sol, reviewer: sample })).toBe(
    "Paws has no review path for sample-agent; choose another reviewer",
  );
});

test("a preset is found by its name in any case, and two names that match are refused", () => {
  const presets = agentPresetsSchema.parse({ Opus: opus, "Night run": opus });
  expect(presetNamed(presets, "opus")).toEqual(opus);
  expect(presetNamed(presets, " night RUN ")).toEqual(opus);
  expect(presetNamed(presets, "sonnet")).toBeUndefined();
  expect(presetNamed(undefined, "opus")).toBeUndefined();
  const problem = (value: unknown) => agentPresetsSchema.safeParse(value).error?.issues[0];
  expect(problem({ Opus: opus, opus })).toMatchObject({
    path: ["opus"],
    message: "repeats another preset's name",
  });
  expect(problem({ Twin: { implementer: opus.reviewer, reviewer: opus.reviewer } })).toMatchObject({
    path: ["Twin"],
    message: expect.stringContaining("different models"),
  });
  expect(problem({ Half: { implementer: opus.implementer } })?.path).toEqual(["Half", "reviewer"]);
  for (const name of ["", " ", "x".repeat(41), "bad/name"])
    expect(problem({ [name]: opus })).toBeDefined();
});

test("agents named in environment variables are ignored and never stop Paws", () => {
  const env = {
    PAWS_DEFAULT_IMPLEMENTER_AGENT: "unknown agent",
    PAWS_DEFAULT_REVIEWER_MODEL: "opus",
    PAWS_DEFAULT_HELPER_EFFORT: "ultra",
  };
  expect(loadEnv(env).defaults).toEqual(loadEnv({}).defaults);
  expect(() => loadEnv({ PAWS_DEFAULT_CI_FIX_ATTEMPTS: "11" })).toThrow(
    "PAWS_DEFAULT_CI_FIX_ATTEMPTS",
  );
});

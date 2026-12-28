import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import {
  agentPresetsSchema,
  agentProfileSchema,
  presetNamed,
  profilesProblem,
  type AgentProfile,
  type AgentProfiles,
} from "./agents";
import { loadDeploymentDefaults, loadEnv } from "./env";
import { AGENTS_EXAMPLE, AGENTS_EXAMPLE_LINE, readInstallationAgents } from "./installation-agents";
import { useMemorySettings } from "./settings-store";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

const opus: AgentProfiles = {
  implementer: { agent: "claude", model: "opus", effort: "high" },
  reviewer: { agent: "codex", model: "review" },
};

function home(env: Record<string, string> = {}) {
  const path = mkdtempSync(join(tmpdir(), "paws-agents-"));
  const settings = useMemorySettings(path, "", loadDeploymentDefaults(env));
  cleanups.push(() => {
    settings.release();
    rmSync(path, { recursive: true, force: true });
  });
  return path;
}

test("a profile takes any agent, model and effort, and drops the retired fast key", () => {
  expect(agentProfileSchema.parse({ agent: "sample-agent" })).toEqual({
    agent: "sample-agent",
    model: null,
  } as object as AgentProfile);
  expect(agentProfileSchema.parse({ ...opus.implementer, fast: true })).toEqual(opus.implementer);
  for (const wrong of [
    { agent: "claude", model: "bad\nmodel" },
    { agent: "claude", model: "two words" },
    { agent: "claude", effort: "bad\neffort" },
    { agent: "claude", executable: "/tmp/evil" },
    { model: "opus" },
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
    "must use different agents or different models",
  );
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
    message: expect.stringContaining("different agents"),
  });
  expect(problem({ Half: { implementer: opus.implementer } })?.path).toEqual(["Half", "reviewer"]);
  for (const name of ["", " ", "x".repeat(41), "bad/name"])
    expect(problem({ [name]: opus })).toBeDefined();
});

test("the installation's file is read on each use, and no message tells its path", () => {
  const paws = home();
  const path = join(paws, "paws.yaml");
  expect(readInstallationAgents(paws)).toEqual({
    path,
    example: AGENTS_EXAMPLE,
    error: expect.stringMatching(
      /the installation's `paws\.yaml`, and that file does not exist.*\{version: 1, agents: /,
    ),
  });
  writeFileSync(path, AGENTS_EXAMPLE);
  expect(readInstallationAgents(paws)).toEqual({
    path,
    profiles: {
      implementer: { agent: "claude", model: null },
      reviewer: { agent: "codex", model: null },
    },
  });
  for (const [text, reason] of [
    ["version: 2", "/version"],
    ["version: 1\nagents:\n  implementer:\n    agent: claude\n", "/agents/reviewer"],
    [`${AGENTS_EXAMPLE}rules: []\n`, "Unrecognized key"],
    [AGENTS_EXAMPLE.replace("codex", "claude"), "/agents Implementer and reviewer"],
    [AGENTS_EXAMPLE.replace("codex", "sample-agent"), "no review path for sample-agent"],
    ["version: 1\nversion: 1\n", "invalid YAML"],
  ] as const) {
    writeFileSync(path, text);
    const { error, example } = readInstallationAgents(paws);
    expect(error).toStartWith("The installation's `paws.yaml` is invalid: ");
    expect(error).not.toContain(paws);
    expect(error).toContain(reason);
    expect(example).toBeUndefined();
  }
  rmSync(path);
  mkdirSync(path);
  expect(readInstallationAgents(paws).error).toBe(
    "The installation's `paws.yaml` could not be read (EISDIR).",
  );
});

test("the one-line example is a valid file with the same agents as the long one", () => {
  const line = parse(AGENTS_EXAMPLE_LINE.replaceAll("`", ""));
  expect(line).toEqual(parse(AGENTS_EXAMPLE));
});

test("PAWS_YAML_PATH names the installation's file", () => {
  const files = home();
  const path = join(files, "agents.yaml");
  writeFileSync(path, AGENTS_EXAMPLE);
  const paws = home({ PAWS_YAML_PATH: path });
  writeFileSync(join(paws, "paws.yaml"), "version: 2");
  expect(readInstallationAgents(paws)).toMatchObject({
    path,
    profiles: { implementer: { agent: "claude" } },
  });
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

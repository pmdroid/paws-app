import { sameModel } from "../core";
import { journal } from "../journal";
import { RunnerAgentIdSchema } from "../runner-protocol";
import { z } from "zod";
import type { ImplementerName } from "./file";
import type { EnvSource } from "./env";

export type AgentProfile = {
  agent: ImplementerName;
  // Invariant: Without it the agent uses its own sign-in, and with it only this provider's key.
  provider?: string;
  model: string | null;
  effort?: string;
};
export type AgentProfiles = {
  implementer: AgentProfile;
  reviewer: AgentProfile;
};
export function defaultAgentProfile(role: "implementer" | "reviewer"): AgentProfile {
  return { agent: role === "reviewer" ? "codex" : "claude", model: null };
}

export type AgentPresets = Record<string, AgentProfiles>;

const modelSchema = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .refine(
    (value) =>
      !/\s/.test(value) &&
      [...value].every((char) => char.charCodeAt(0) > 31 && char.charCodeAt(0) !== 127),
  );

export const agentProfileSchema = z
  .strictObject({
    agent: RunnerAgentIdSchema,
    provider: z
      .string()
      .max(64)
      .regex(/^[a-z][a-z0-9-]*$/)
      .optional(),
    model: modelSchema.nullable().default(null),
    effort: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .regex(/^[a-zA-Z0-9_-]+$/)
      .optional(),
    fast: z.boolean().optional(),
  })
  .transform(({ fast: _fast, ...profile }) => profile as AgentProfile);

const presetNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(40)
  .regex(/^[a-zA-Z0-9 ._-]+$/);

const presetKey = (name: string) => name.trim().toLowerCase();

export const agentPresetsSchema = z
  .record(
    presetNameSchema,
    z.strictObject({ implementer: agentProfileSchema, reviewer: agentProfileSchema }),
  )
  .superRefine((presets, context) => {
    const names = new Set<string>();
    for (const [name, preset] of Object.entries(presets)) {
      const problem = names.has(presetKey(name))
        ? "repeats another preset's name"
        : profilesProblem(preset);
      names.add(presetKey(name));
      if (problem) context.addIssue({ code: "custom", path: [name], message: problem });
    }
  });

export function presetNamed(presets: AgentPresets | undefined, name: string) {
  return Object.entries(presets ?? {}).find(
    ([preset]) => presetKey(preset) === presetKey(name),
  )?.[1];
}

const RETIRED_PROFILES = {
  helper: "Ignoring agents.helper. Helpers use the workspace key.",
  reviewer_fallback: "Ignoring agents.reviewer_fallback. Reviews wait for the reviewer.",
};
const noted = new Set<string>();
function noteOnce(key: string, message: string) {
  if (noted.has(key)) return;
  journal(message);
  noted.add(key);
}
export function noteRetiredProfiles(agents: object) {
  for (const [key, message] of Object.entries(RETIRED_PROFILES))
    if (Object.hasOwn(agents, key)) noteOnce(key, message);
}
export function noteIgnoredAgentVariables(env: EnvSource) {
  if (Object.keys(env).some((name) => /^PAWS_DEFAULT_(IMPLEMENTER|REVIEWER|HELPER)_/.test(name)))
    noteOnce(
      "variables",
      "Ignoring PAWS_DEFAULT_IMPLEMENTER_*, PAWS_DEFAULT_REVIEWER_* and PAWS_DEFAULT_HELPER_*. Paws reads its agents from paws.yaml.",
    );
}

export function versionedModel(id: string) {
  const match = /^[a-z]+-(\d+(?:\.\d+)*)-(.+)$/.exec(id);
  if (match) return { family: match[2]!.toLowerCase(), version: match[1]!.split(".").map(BigInt) };
  const named = /^claude-([a-z]+)-(\d+(?:-\d+)*)$/.exec(id);
  if (named) return { family: named[1]!, version: named[2]!.split("-").map(BigInt) };
}

const REVIEW_PATHS: Partial<Record<ImplementerName, "review command" | "ACP reviewer">> = {
  claude: "review command",
  codex: "review command",
  opencode: "ACP reviewer",
};

export const reviewPath = (agent: ImplementerName) => REVIEW_PATHS[agent];

export function sharesModel(a: AgentProfile, b: AgentProfile) {
  // Why: Without a name, each agent uses its own default, so only the same agent shares it.
  if (a.model === null || b.model === null) return a.agent === b.agent && a.model === b.model;
  return sameModel(a.model, b.model);
}

export function profilesProblem({
  implementer,
  reviewer,
}: Partial<AgentProfiles>): string | undefined {
  if (reviewer && REVIEW_PATHS[reviewer.agent] === undefined)
    return `Paws has no review path for ${reviewer.agent}; choose another reviewer`;
  if (implementer && reviewer && sharesModel(implementer, reviewer))
    return "Implementer and reviewer must use different models";
}

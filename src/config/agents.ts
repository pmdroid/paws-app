import { sameModel } from "../core";
import { RunnerAgentIdSchema } from "../runner-protocol";
import { z } from "zod";

export type AgentProfile = {
  agent: string;
  // Invariant: Without it the agent uses its own sign-in, and with it only this provider's key.
  provider?: string;
  model: string | null;
  effort?: string;
};
export type AgentProfiles = {
  implementer: AgentProfile;
  reviewer: AgentProfile;
};

export type AgentPresets = Record<string, AgentProfiles>;

export const modelSchema = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .refine(
    (value) =>
      !/\s/.test(value) &&
      [...value].every((char) => char.charCodeAt(0) > 31 && char.charCodeAt(0) !== 127),
  );

export const providerSchema = z
  .string()
  .max(64)
  .regex(/^[a-z][a-z0-9-]*$/);

export const agentProfileSchema = z
  .strictObject({
    agent: RunnerAgentIdSchema,
    provider: providerSchema.optional(),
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

export function sharesModel(a: AgentProfile, b: AgentProfile) {
  // Why: Without a name, each agent uses its own default, so only the same agent shares it.
  if (a.model === null || b.model === null) return a.agent === b.agent && a.model === b.model;
  return sameModel(a.model, b.model);
}

export function profilesProblem({
  implementer,
  reviewer,
}: Partial<AgentProfiles>): string | undefined {
  if (implementer && reviewer && sharesModel(implementer, reviewer))
    return "Implementer and reviewer must use different models";
}

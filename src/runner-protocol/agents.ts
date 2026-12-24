import { z } from "zod";

export const RUNNER_CODING_AGENTS = ["claude", "codex", "grok", "opencode"] as const;
export type RunnerCodingAgent = (typeof RUNNER_CODING_AGENTS)[number];
export const CENTRAL_CREDENTIAL_AGENTS: readonly string[] = ["claude", "codex"];

export const RunnerAgentIdSchema = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/);
export function legacyAgent(id: string): id is RunnerCodingAgent {
  return RUNNER_CODING_AGENTS.some((agent) => agent === id);
}

export function requireRunnerAgent(id: string) {
  if (!legacyAgent(id)) throw new Error("Unknown agent on this runner: " + id);
  if (id === "grok") throw new Error("Grok is no longer supported by this runner.");
  return id;
}
export const RunnerAgentVersionSchema = z
  .string()
  .max(64)
  .regex(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/);
const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/);

export const RunnerAgentTargetSchema = z.strictObject({
  id,
  agent: z.enum(RUNNER_CODING_AGENTS),
  version: RunnerAgentVersionSchema,
  integrity: z.string().regex(/^sha512-[A-Za-z0-9+/]{86}==$/),
  nativeVersion: RunnerAgentVersionSchema.nullable(),
  packages: z
    .array(
      z.strictObject({
        name: z
          .string()
          .max(214)
          .regex(/^(?:@[A-Za-z0-9][A-Za-z0-9._-]*\/)?[A-Za-z0-9][A-Za-z0-9._-]*$/),
        version: RunnerAgentVersionSchema,
        integrity: z.string().regex(/^sha512-[A-Za-z0-9+/]{86}==$/),
      }),
    )
    .min(1)
    .max(64),
});

export const RunnerAgentTargetsSchema = z
  .array(RunnerAgentTargetSchema)
  .max(RUNNER_CODING_AGENTS.length)
  .refine((targets) => new Set(targets.map((target) => target.agent)).size === targets.length);

export const RunnerInstalledAgentSchema = z.object({
  agent: RunnerAgentIdSchema,
  version: RunnerAgentVersionSchema,
  status: z.enum(["current", "installing", "waiting", "failed"]),
  target: id.optional(),
  sessions: z.number().int().min(0).max(1024).optional(),
  error: z.string().min(1).max(500).optional(),
});

export const RunnerInstalledAgentsSchema = z.array(RunnerInstalledAgentSchema).max(16);

export type RunnerAgentTarget = z.infer<typeof RunnerAgentTargetSchema>;
export type RunnerInstalledAgent = z.infer<typeof RunnerInstalledAgentSchema>;

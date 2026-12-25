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
const integrity = z.string().regex(/^sha512-[A-Za-z0-9+/]{86}==$/);
const packageName = z
  .string()
  .max(214)
  .regex(/^(?:@[A-Za-z0-9][A-Za-z0-9._-]*\/)?[A-Za-z0-9][A-Za-z0-9._-]*$/);

export const RunnerAgentTargetSchema = z.strictObject({
  id,
  agent: z.enum(RUNNER_CODING_AGENTS),
  version: RunnerAgentVersionSchema,
  integrity,
  nativeVersion: RunnerAgentVersionSchema.nullable(),
  packages: z
    .array(z.strictObject({ name: packageName, version: RunnerAgentVersionSchema, integrity }))
    .min(1)
    .max(64),
});

/* Security: Everything here is data. `command` is a file inside `package`, never a shell line,
 * and the installer refuses one that leaves the package or is a shell script.
 */
export const RunnerPluginProgramSchema = z.strictObject({
  package: packageName,
  command: z
    .string()
    .max(256)
    .regex(/^[A-Za-z0-9_][A-Za-z0-9._-]*(?:\/[A-Za-z0-9_][A-Za-z0-9._-]*)*$/),
  args: z
    .array(
      z
        .string()
        .max(256)
        .refine((arg) => ![...arg].some((char) => char.charCodeAt(0) < 0x20 || char === "\x7f")),
    )
    .max(16),
  limitPhrases: z.array(z.string().trim().min(3).max(80)).max(8),
  restoresSessions: z.boolean(),
});

export const RunnerPluginAgentTargetSchema = RunnerAgentTargetSchema.extend({
  agent: RunnerAgentIdSchema.refine((agent) => !legacyAgent(agent)),
  nativeVersion: z.null(),
  program: RunnerPluginProgramSchema,
}).refine((target) =>
  target.packages.some(
    (pin) =>
      pin.name === target.program.package &&
      pin.version === target.version &&
      pin.integrity === target.integrity,
  ),
);

/* Invariant: Each agent reports at most two inventory rows and the heartbeat takes 16, so the
 * three built-ins leave room for five plugins. The installer reads at most 65,536 bytes.
 */
const PLUGIN_AGENT_LIMIT = 5;
const REQUEST_FILE_BUDGET = 60_000;

export const RunnerAnyAgentTargetSchema = z.union([
  RunnerAgentTargetSchema,
  RunnerPluginAgentTargetSchema,
]);

/* Why: The batch is checked only for what bounds the inventory, so one target the runner refuses
 * gets its own failed row and its siblings still install.
 */
export const RunnerAgentTargetsSchema = z
  .array(z.looseObject({ id, agent: RunnerAgentIdSchema, version: RunnerAgentVersionSchema }))
  .max(16)
  .refine((targets) => new Set(targets.map((target) => target.agent)).size === targets.length)
  .refine(
    (targets) =>
      targets.filter((target) => !legacyAgent(target.agent)).length <= PLUGIN_AGENT_LIMIT,
  )
  .refine((targets) => JSON.stringify(targets).length <= REQUEST_FILE_BUDGET);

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

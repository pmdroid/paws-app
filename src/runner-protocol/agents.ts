import { createHash } from "node:crypto";
import { z } from "zod";
import { AGENT_LOCKFILE_LIMIT, readAgentLockfile, type LockedPackage } from "../core";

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

export const AGENT_PLATFORMS = ["linux-x64", "linux-arm64"] as const;
export type AgentPlatform = (typeof AGENT_PLATFORMS)[number];
export type PerPlatform = string | Record<AgentPlatform, string>;
export const onPlatform = (value: PerPlatform, platform: AgentPlatform) =>
  typeof value === "string" ? value : value[platform];

const perPlatform = (value: z.ZodString) =>
  z.union([value, z.strictObject({ "linux-x64": value, "linux-arm64": value })]);
const packageName = z
  .string()
  .max(214)
  .regex(/^(?:@[A-Za-z0-9][A-Za-z0-9._-]*\/)?[A-Za-z0-9][A-Za-z0-9._-]*$/);
const command = z
  .string()
  .max(256)
  .regex(/^[A-Za-z0-9_][A-Za-z0-9._-]*(?:\/[A-Za-z0-9_][A-Za-z0-9._-]*)*$/);
/* Security: Everything here is data. `command` is a file inside `package`, never a shell line,
 * and the installer refuses one that leaves the package or is a shell script.
 */
const executable = z.strictObject({
  package: perPlatform(packageName),
  command: perPlatform(command),
});

const AgentProgramSchema = z
  .strictObject({
    agent: RunnerAgentIdSchema,
    version: RunnerAgentVersionSchema,
    program: executable.extend({
      args: z
        .array(
          z
            .string()
            .max(256)
            .refine(
              (arg) => ![...arg].some((char) => char.charCodeAt(0) < 0x20 || char === "\x7f"),
            ),
        )
        .max(16),
      limitPhrases: z.array(z.string().trim().min(3).max(80)).max(8),
      restoresSessions: z.boolean(),
      sessionVersions: z.array(RunnerAgentVersionSchema).max(32).optional(),
    }),
    review: executable.optional(),
    lockfile: z.string().max(AGENT_LOCKFILE_LIMIT),
  })
  .superRefine(({ program, review, version, lockfile }, context) => {
    const problem = (message: string) => context.addIssue({ code: "custom", message });
    let packages: ReadonlyMap<string, LockedPackage>;
    try {
      packages = readAgentLockfile(lockfile);
    } catch (error) {
      return problem((error as Error).message);
    }
    for (const platform of AGENT_PLATFORMS) {
      const name = onPlatform(program.package, platform);
      const found = packages.get(name)?.version;
      if (found !== version)
        problem(
          found
            ? `The lockfile has ${name} ${found}, but the program's version is ${version}`
            : `The lockfile doesn't contain the program's package ${name}`,
        );
      const tool = review && onPlatform(review.package, platform);
      if (tool && !packages.has(tool))
        problem(`The lockfile doesn't contain the review program's package ${tool}`);
    }
  });

/* Invariant: What a plugin declares, and `id`, the sha256 of it. */
export const RunnerPluginAgentTargetSchema = AgentProgramSchema.safeExtend({
  id: z.string().regex(/^[a-f0-9]{64}$/),
});
export type RunnerPluginAgentTarget = z.infer<typeof RunnerPluginAgentTargetSchema>;

export function agentTarget(declared: unknown): RunnerPluginAgentTarget {
  const program = AgentProgramSchema.parse(declared);
  return { id: createHash("sha256").update(JSON.stringify(program)).digest("hex"), ...program };
}

export const PLUGIN_AGENT_LIMIT = 8;
/* Invariant: The installer reads at most this many bytes too. */
export const AGENT_LIST_LIMIT = 1024 * 1024;

const AgentListSchema = z.strictObject({
  format: z.literal(1),
  agents: z
    .array(RunnerPluginAgentTargetSchema)
    .max(PLUGIN_AGENT_LIMIT)
    .refine((agents) => new Set(agents.map(({ agent }) => agent)).size === agents.length),
});

/* Invariant: The list of agents is one text from here to the installer, which compares its checksum. Nothing on the way writes it again from its parts. It takes the first eight agents. */
export function agentListText(agents: readonly RunnerPluginAgentTarget[]): string {
  const text = JSON.stringify(
    AgentListSchema.parse({ format: 1, agents: agents.slice(0, PLUGIN_AGENT_LIMIT) }),
  );
  readAgentList(text);
  return text;
}

export function readAgentList(text: string): RunnerPluginAgentTarget[] {
  if (new TextEncoder().encode(text).length > AGENT_LIST_LIMIT)
    throw new Error("The list of agents is larger than 1 MB");
  return AgentListSchema.parse(JSON.parse(text)).agents;
}

export const RunnerInstalledAgentSchema = z.object({
  agent: RunnerAgentIdSchema,
  version: RunnerAgentVersionSchema,
  status: z.enum(["current", "installing", "failed"]),
  target: RunnerPluginAgentTargetSchema.shape.id.optional(),
  error: z.string().min(1).max(500).optional(),
});
export const RunnerInstalledAgentsSchema = z
  .array(RunnerInstalledAgentSchema)
  .max(PLUGIN_AGENT_LIMIT);
export type RunnerInstalledAgent = z.infer<typeof RunnerInstalledAgentSchema>;

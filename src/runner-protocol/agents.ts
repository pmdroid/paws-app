import { z } from "zod";
import { MINIMUM_RUNNER_VERSION, type RunnerVersion } from "./versions";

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

const command = z
  .string()
  .max(256)
  .regex(/^[A-Za-z0-9_][A-Za-z0-9._-]*(?:\/[A-Za-z0-9_][A-Za-z0-9._-]*)*$/);
const reviewTool = RunnerAgentTargetSchema.pick({ version: true, integrity: true, packages: true })
  .extend({
    program: z.strictObject({
      package: RunnerAgentTargetSchema.shape.packages.element.shape.name,
      command,
    }),
  })
  .refine((tool) =>
    tool.packages.some(
      (pin) =>
        pin.name === tool.program.package &&
        pin.version === tool.version &&
        pin.integrity === tool.integrity,
    ),
  );

const packageName = RunnerAgentTargetSchema.shape.packages.element.shape.name;
/* Security: Everything here is data. `command` is a file inside `package`, never a shell line,
 * and the installer refuses one that leaves the package or is a shell script.
 * Invariant: Runners up to 0.1.149 refuse a `package` per platform and every target sent with it.
 */
const RunnerPluginProgramSchema = z.strictObject({
  package: z.union([
    packageName,
    z.strictObject({ "linux-x64": packageName, "linux-arm64": packageName }),
  ]),
  command: z.union([command, z.strictObject({ "linux-x64": command, "linux-arm64": command })]),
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
  sessionVersions: z.array(RunnerAgentVersionSchema).max(32).optional(),
});

/* Invariant: This runner and older ones can't install the Claude, Codex and OpenCode packages, and they refuse every target sent with OpenCode's. Work stays on the copies that ship with Paws until the minimum is newer. */
const LAST_RUNNER_WITHOUT_AGENT_PACKAGES = "0.1.149";

export function runnerInstallsAgentPackages(version: string) {
  return Bun.semver.order(version, LAST_RUNNER_WITHOUT_AGENT_PACKAGES) > 0;
}

export function runnersInstallAgentPackages(minimum: RunnerVersion = MINIMUM_RUNNER_VERSION) {
  return runnerInstallsAgentPackages(minimum.join("."));
}

export const AgentPackageSchema = z.strictObject({
  kind: z.literal("package"),
  package: RunnerAgentTargetSchema.shape.packages.element.shape.name,
  version: RunnerAgentVersionSchema,
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});

export function validAgentPackage(agent: string, pin?: z.infer<typeof AgentPackageSchema>) {
  return legacyAgent(agent)
    ? agent !== "grok" && pin?.package === `@pmdroid/paws-plugin-${agent}`
    : !pin;
}

const pluginTarget = RunnerAgentTargetSchema.extend({
  agent: RunnerAgentIdSchema,
  implementation: AgentPackageSchema.optional(),
  nativeVersion: z.null(),
  program: RunnerPluginProgramSchema,
  review: z
    .strictObject({ "linux-x64": reviewTool.optional(), "linux-arm64": reviewTool.optional() })
    .refine((tools) => !!(tools["linux-x64"] || tools["linux-arm64"]))
    .optional(),
}).refine((target) => {
  const pinned = (name: string) =>
    target.packages.find((pin) => pin.name === name && pin.version === target.version)?.integrity;
  const { package: names } = target.program;
  if (typeof names === "string") return pinned(names) === target.integrity;
  // Invariant: With a package per platform, the target carries the integrity of the x64 one.
  return pinned(names["linux-x64"]) === target.integrity && !!pinned(names["linux-arm64"]);
});

export const RunnerPluginAgentTargetSchema = pluginTarget.refine(
  (t) =>
    validAgentPackage(t.agent, t.implementation) &&
    (t.implementation ||
      (!t.review &&
        typeof t.program.command === "string" &&
        typeof t.program.package === "string")),
);

/* Invariant: Each agent reports at most two inventory rows and the heartbeat takes 16, so the
 * three built-ins leave room for five plugins. The installer reads at most 65,536 bytes.
 */
const PLUGIN_AGENT_LIMIT = 5;
const REQUEST_FILE_BUDGET = 60_000;

export const RunnerAgentTargetsSchema = z
  .array(z.union([RunnerAgentTargetSchema, RunnerPluginAgentTargetSchema]))
  .max(16)
  .refine((targets) => new Set(targets.map((target) => target.agent)).size === targets.length)
  .refine(
    (targets) =>
      targets.filter((target) => !legacyAgent(target.agent)).length <= PLUGIN_AGENT_LIMIT,
  )
  .refine(
    (targets) => new TextEncoder().encode(JSON.stringify(targets)).length <= REQUEST_FILE_BUDGET,
  );

const builtin = z.strictObject({
  kind: z.literal("builtin"),
  integrity: RunnerAgentTargetSchema.shape.integrity,
});
const installed = z.object({
  implementation: z.discriminatedUnion("kind", [builtin, AgentPackageSchema]).optional(),
  agent: RunnerAgentIdSchema,
  version: RunnerAgentVersionSchema,
  status: z.enum(["current", "installing", "waiting", "failed"]),
  target: id.optional(),
  sessions: z.number().int().min(0).max(1024).optional(),
  error: z.string().min(1).max(500).optional(),
});
export const RunnerInstalledAgentSchema = installed.refine(
  ({ agent, implementation, target }) =>
    !implementation ||
    (implementation.kind === "builtin"
      ? legacyAgent(agent) && agent !== "grok"
      : !!target && validAgentPackage(agent, implementation)),
);

export function agentInventory(rows: RunnerInstalledAgent[], requested: boolean) {
  if (requested) return rows;
  return rows
    .filter((row) => row.implementation?.kind !== "package")
    .map(({ implementation: _, ...row }) => row);
}

export const RunnerInstalledAgentsSchema = z.array(RunnerInstalledAgentSchema).max(16);

export type RunnerAgentTarget = z.infer<typeof RunnerAgentTargetSchema>;
export type RunnerPluginAgentTarget = z.infer<typeof RunnerPluginAgentTargetSchema>;
export type RunnerInstalledAgent = z.infer<typeof RunnerInstalledAgentSchema>;

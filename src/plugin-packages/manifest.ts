import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import {
  checksStage,
  implementStage,
  reviewStage,
  PLUGIN_API_VERSION,
  PLUGIN_KINDS,
  MOVED_PLUGINS,
  missingStageNeeds,
  validSettings,
  SHIPPED_PLUGIN_IDS,
  isPluginHost,
  type CheckNeed,
  type PluginDefinition,
  type PluginSettingsDeclaration,
} from "../plugins";

export const PLUGIN_MANIFEST = "paws-plugin.json";
export const MAX_PLUGIN_BYTES = 10 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 64 * 1024;

export class PluginPackageError extends Error {
  override name = "PluginPackageError";
}

export const pluginId = z
  .string()
  .max(64)
  .regex(/^(?:1password|[a-z][a-z0-9-]*)$/);
export const pluginLabel = z.string().trim().min(1).max(80);
export const packageName = z
  .string()
  .max(214)
  .regex(/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/);
export const exactVersion = z
  .string()
  .max(64)
  .regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/);

const toolName = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/);
const toolPath = z
  .string()
  .regex(/^[a-zA-Z0-9._-]{1,100}$/)
  .refine((name) => name !== "." && name !== "..");
const download = z.strictObject({
  url: z.url({ protocol: /^https$/ }).max(2048),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  archiveMember: toolPath.optional(),
});
const StageTools = z
  .array(
    z.strictObject({
      name: toolName,
      version: exactVersion,
      downloads: z.strictObject({ x64: download, arm64: download }),
      trustedFiles: z
        .array(z.strictObject({ path: toolPath, content: z.string().max(65536) }))
        .max(8)
        .optional(),
      discardStderr: z.boolean().optional(),
      outputJsonFields: z
        .array(
          z.strictObject({
            name: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/),
            type: z.enum(["string", "integer"]),
          }),
        )
        .min(1)
        .max(16)
        .refine((fields) => new Set(fields.map(({ name }) => name)).size === fields.length)
        .optional(),
      httpsHosts: z
        .array(
          z
            .string()
            .max(253)
            .regex(
              /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/,
            ),
        )
        .max(8)
        .optional(),
      requiresFullHistory: z.boolean().optional(),
      refuseCandidateFiles: z.array(toolPath).max(16).optional(),
    }),
  )
  .max(16)
  .refine((tools) => new Set(tools.map(({ name }) => name)).size === tools.length);

const Manifest = z.strictObject({
  format: z.literal(1),
  package: packageName,
  version: exactVersion,
  id: pluginId,
  kind: z.enum(PLUGIN_KINDS),
  label: pluginLabel,
  apiVersion: z.literal(PLUGIN_API_VERSION),
  needs: z.array(z.string().trim().min(1).max(64)).max(32),
  /* Invariant: What an extension holds. Its options schema is here so that installing never runs the package. */
  check: z
    .strictObject({
      configSchema: z.union([z.boolean(), z.record(z.string(), z.json())]),
    })
    .optional(),
  tools: StageTools.optional(),
  /* Why: A plugin that is off or can't start still has a settings page, and its code doesn't run to say what is on it. */
  settings: z.custom<PluginSettingsDeclaration>(validSettings).optional(),
  /* Security: The only sites that the plugin's links and its "connect" buttons may open. */
  hosts: z.array(z.string().refine(isPluginHost)).max(16).optional(),
  /* Security: A plain file name, so it can't point outside the package. */
  entry: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\.js$/),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});
export type PluginManifest = z.infer<typeof Manifest>;

export type PluginPackage = Readonly<{ manifest: PluginManifest; code: Uint8Array<ArrayBuffer> }>;

export function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/* Security: Paws' own plugins keep their IDs, so only their own packages may use them. */
export function isOwnPackage(kind: PluginDefinition["kind"], id: string, name: string) {
  return MOVED_PLUGINS.some(
    (moved) => moved.kind === kind && moved.id === id && moved.package === name,
  );
}

const BUILTIN_CHECKS: ReadonlySet<string> = new Set(
  [checksStage, implementStage, reviewStage].map(({ definition }) => definition.name),
);

export function refuseReserved(kind: PluginDefinition["kind"], id: string, name: string) {
  const reserved = new PluginPackageError(`The ID "${id}" belongs to one of Paws' own plugins.`);
  // Invariant: A Closeout file names a check by its ID alone, so all kinds that check share one set of names.
  if ((kind === "stage" || kind === "extension") && BUILTIN_CHECKS.has(id)) throw reserved;
  if (isOwnPackage(kind, id, name)) return;
  // Invariant: An extension shares its name with every kind, so it can't take the name of any plugin of ours.
  if (kind === "extension" && Object.values(SHIPPED_PLUGIN_IDS).some((ids) => ids.includes(id)))
    throw reserved;
  if (kind === "stage" && SHIPPED_PLUGIN_IDS.extension.includes(id)) throw reserved;
  if (SHIPPED_PLUGIN_IDS[kind].includes(id)) throw reserved;
}

export function problems(error: z.ZodError): string {
  return [...new Set(error.issues.map(({ path }) => path.join(".") || "file"))].join(", ");
}

export function parsePluginManifest(bytes: Uint8Array): PluginManifest {
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch (error) {
    throw new PluginPackageError(`${PLUGIN_MANIFEST} isn't valid JSON.`, { cause: error });
  }
  const versions = z.object({ format: z.unknown(), apiVersion: z.unknown() }).safeParse(raw);
  if (versions.success && versions.data.format !== 1)
    throw new PluginPackageError("This plugin uses a package format that this Paws can't read.");
  if (versions.success && versions.data.apiVersion !== PLUGIN_API_VERSION)
    throw new PluginPackageError(
      `This plugin needs plugin API version ${String(versions.data.apiVersion)}. This Paws has version ${PLUGIN_API_VERSION}.`,
    );
  const parsed = Manifest.safeParse(raw);
  if (!parsed.success)
    throw new PluginPackageError(`${PLUGIN_MANIFEST} is invalid: ${problems(parsed.error)}.`);
  if (parsed.data.tools && parsed.data.kind !== "stage")
    throw new PluginPackageError("Only check stages can declare tools.");
  requireExtensionParts(parsed.data);
  refuseReserved(parsed.data.kind, parsed.data.id, parsed.data.package);
  return parsed.data;
}

const CHECK_NEEDS: Record<CheckNeed, true> = {
  browser: true,
  evidence: true,
  compare: true,
  progress: true,
  agentEvidence: true,
};

/* Security: An admin approves what this manifest says, so it can't be silent about a part that Paws doesn't know. */
function requireExtensionParts({ kind, check, needs, settings, hosts }: PluginManifest) {
  if (kind !== "extension") {
    if (check) throw new PluginPackageError("Only an extension can declare a check.");
    return;
  }
  if (!check) throw new PluginPackageError("An extension needs a check.");
  if (settings || hosts)
    throw new PluginPackageError("An extension can't declare settings or hosts yet.");
  const unknown = needs.filter((need) => !Object.hasOwn(CHECK_NEEDS, need));
  if (unknown.length || new Set(needs).size !== needs.length)
    throw new PluginPackageError(
      `An extension can only need ${new Intl.ListFormat("en").format(Object.keys(CHECK_NEEDS))}, each once.${unknown.length ? ` This one asks for ${unknown.join(", ")}.` : ""}`,
    );
}

/* Why: Without this the check would block every Closeout that needs it. */
export function requireStageNeeds(needs: readonly string[], id: string): void {
  // Security: Only the reserved adapter receives one scoped receipt from the built-in checks stage.
  if (id === "rulecheck" && needs.length === 1 && needs[0] === "readCheckResults") return;
  const planned = new Set(["runTool", "launchTrustedCandidate", "visitPages"]);
  const lacking = missingStageNeeds(needs).filter((need) => !planned.has(need));
  if (lacking.length)
    throw new PluginPackageError(
      `This plugin needs ${lacking.join(" and ")}. Paws can't give a check that yet.`,
    );
}

/* Security: Check everything about a package without running any of its code. */
export function verifyPluginPackage(manifestBytes: Uint8Array, code: Uint8Array<ArrayBuffer>) {
  const manifest = parsePluginManifest(manifestBytes);
  if (code.byteLength > MAX_PLUGIN_BYTES)
    throw new PluginPackageError("The plugin file is larger than 10 MB.");
  if (sha256(code) !== manifest.sha256)
    throw new PluginPackageError("The plugin file doesn't match the checksum in its manifest.");
  return Object.freeze({ manifest, code }) satisfies PluginPackage;
}

async function readRegularFile(folder: string, name: string, limit: number) {
  const path = join(folder, name);
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW).catch(
    (error: NodeJS.ErrnoException) => {
      throw new PluginPackageError(
        error.code === "ELOOP" ? `${name} is a link.` : `${name} can't be read.`,
        { cause: error },
      );
    },
  );
  try {
    const { size } = await file.stat().then((stat) => {
      if (!stat.isFile()) throw new PluginPackageError(`${name} isn't a regular file.`);
      return stat;
    });
    if (size > limit) throw new PluginPackageError(`${name} is too large.`);
    return new Uint8Array(await file.readFile());
  } finally {
    await file.close();
  }
}

export async function readPluginPackage(folder: string): Promise<PluginPackage> {
  const stat = await lstat(folder).catch((error: unknown) => {
    throw new PluginPackageError("The plugin folder can't be read.", { cause: error });
  });
  if (!stat.isDirectory()) throw new PluginPackageError("The plugin path isn't a folder.");
  const manifestBytes = await readRegularFile(folder, PLUGIN_MANIFEST, MAX_MANIFEST_BYTES);
  const { entry } = parsePluginManifest(manifestBytes);
  return verifyPluginPackage(manifestBytes, await readRegularFile(folder, entry, MAX_PLUGIN_BYTES));
}

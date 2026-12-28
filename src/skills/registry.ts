import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { WORKSPACE_HOOK_LIMIT, type WorkspaceHook } from "../core";
import {
  agentLabel,
  agentLabels,
  agentsWith,
  firstWorkspaceId,
  getSkillSteps,
  listHooksSteps,
  markSkillRemovedSteps,
  repairSkillBundleSteps,
  saveHookSteps,
  saveSkillSteps,
  setSkillAgentsSteps,
  type Db,
  type Q,
  type SkillPin,
  type SkillSource,
} from "../db";
import { journalCaught } from "../journal";
import type { RunFileObjects } from "../run-files";
import {
  digest,
  readStoredBundle,
  skillBundleKey,
  skillBundlePath,
  skillContentHash,
  skillManifestName,
  SkillError,
  skillPath,
  skillSubfolder,
  validSkillName,
  writeSkillBundle,
  type SkillFiles,
} from "./bundle";
import { skillFolders, skillManifests, type SkillFolder } from "./discover";
import { hookFiles, skillHooks, type SkillHook } from "./hooks";
import type { SkillRequest, SkillResolver } from "./resolve";

function noHookAgent(q: Pick<Q, "agentProviders">) {
  const names = agentsWith(q, "hooks").map((agent) => agentLabel(q, agent));
  return names.length
    ? `Hooks run only for ${new Intl.ListFormat("en").format(names)}. Choose one of them, or leave the hooks out.`
    : "No installed agent runs hooks. Leave the hooks out.";
}

export type SkillRegistry = {
  store: Db;
  root: string;
  resolver: SkillResolver;
  objects?: RunFileObjects;
  now: number;
  limit?: number;
  signal?: AbortSignal;
};

/* Invariant: An agent that a skill already has stays allowed while its plugin isn't installed. */
export function skillAgents(
  store: Pick<Db, "agentProviders">,
  agents: readonly string[] | undefined,
  kept: readonly string[] = [],
): string[] {
  const offered = [...new Set([...agentsWith(store, "skills"), ...kept])];
  const chosen = offered.filter((agent) => agents?.includes(agent) ?? true);
  const unknown = agents?.filter((agent) => !offered.includes(agent)) ?? [];
  if (unknown.length)
    throw new SkillError(`Skills do not apply to ${agentLabels(store, unknown)}.`);
  if (chosen.length === 0) throw new SkillError("Choose at least one agent for this skill.");
  return chosen;
}

export async function addSkill(
  registry: SkillRegistry,
  request: SkillRequest,
  options: { name?: string; agents?: readonly string[] } = {},
): Promise<SkillPin> {
  const agents = skillAgents(registry.store, options.agents);
  const resolved = await registry.resolver.resolve(request, registry.signal);
  const name = chooseName(options.name, resolved.files, resolved.suggestedName);
  return pin(
    registry,
    { name, source: resolved.source, version: resolved.version, agents },
    resolved.files,
  );
}

export type FoundSkill = SkillFolder & { added: boolean; hooks: SkillHook[] };

export async function findSkills(
  registry: SkillRegistry,
  request: SkillRequest,
): Promise<FoundSkill[]> {
  const resolved = await registry.resolver.resolve(request, registry.signal, (tree) => [
    ...skillManifests(tree),
    ...hookFiles(tree),
  ]);
  const found: FoundSkill[] = [];
  for (const skill of skillFolders(resolved.files, resolved.suggestedName)) {
    const name = skillName(skill.name);
    const existing = await registry.store.run((q) => getSkillSteps(q, name));
    found.push({
      ...skill,
      name,
      added: existing !== null && existing.removedAt === null,
      hooks: skillHooks(resolved.files, skill.path),
    });
  }
  return found;
}

export async function addSkills(
  registry: SkillRegistry,
  request: SkillRequest,
  paths: readonly string[],
  options: { agents?: readonly string[]; hooks?: readonly string[] } = {},
): Promise<{ skills: SkillPin[]; hooks: WorkspaceHook[] }> {
  const agents = skillAgents(registry.store, options.agents);
  if (paths.length === 0) throw new SkillError("Choose at least one skill to add.");
  if (paths.some((path) => path !== "" && skillPath(path) !== path))
    throw new SkillError("The subfolder must be a relative path.");
  const resolved = await registry.resolver.resolve(request, registry.signal, (tree) => [
    ...paths,
    ...hookFiles(tree),
  ]);
  const hookAgents = agentsWith(registry.store, "hooks").filter((agent) => agents.includes(agent));
  const chosen = paths.map((path) => {
    const files = skillSubfolder(resolved.files, path || undefined);
    const name = chooseName(undefined, files, path.split("/").at(-1) || resolved.suggestedName);
    const hooks = skillHooks(resolved.files, path).flatMap(({ id, event, ...hook }) =>
      event !== null && options.hooks?.includes(id)
        ? [
            {
              id: `hook_${randomUUID().replaceAll("-", "")}`,
              event,
              matcher: hook.matcher,
              command: hook.command,
              timeoutSeconds: hook.timeoutSeconds,
              agents: hookAgents,
              skill: name,
            },
          ]
        : [],
    );
    return { path, files, name, hooks };
  });
  const hooks = chosen.flatMap((skill) => skill.hooks);
  if (hooks.length && hookAgents.length === 0) throw new SkillError(noHookAgent(registry.store));
  const { store } = registry;
  if ((await store.run(listHooksSteps)).length + hooks.length > WORKSPACE_HOOK_LIMIT)
    throw new SkillError(
      `Paws runs at most ${WORKSPACE_HOOK_LIMIT} hooks. Remove some, or add fewer of this skill's hooks.`,
      409,
    );
  const pins: SkillPin[] = [];
  for (const { path, files, name } of chosen) {
    const subfolder = [resolved.source.subfolder, path].filter(Boolean).join("/");
    pins.push(
      await pin(
        registry,
        {
          name,
          source: subfolder ? { ...resolved.source, subfolder } : resolved.source,
          version: resolved.version,
          agents,
        },
        files,
      ),
    );
  }
  await store.transaction(function* (q) {
    for (const hook of hooks) yield* saveHookSteps(q, hook, registry.now);
  });
  return { skills: pins, hooks };
}

export async function addUploadedSkill(
  registry: SkillRegistry,
  folder: string,
  files: SkillFiles,
  options: { name?: string; agents?: readonly string[] } = {},
): Promise<SkillPin> {
  const agents = skillAgents(registry.store, options.agents);
  const name = chooseName(options.name, files, folder);
  const version = skillContentHash(files).slice(0, 12);
  return pin(registry, { name, source: { kind: "upload", folder }, version, agents }, files);
}

export async function updateSkill(
  registry: SkillRegistry,
  name: string,
): Promise<{ before: SkillPin; after: SkillPin }> {
  const before = await registry.store.run((q) => activeSkillSteps(q, name));
  if (before.source.kind === "upload")
    throw new SkillError("An uploaded skill has no source to update. Upload the folder again.");
  const resolved = await registry.resolver.resolve(before.source, registry.signal);
  if (resolved.version === before.version) return { before, after: before };
  const after = await pin(
    registry,
    { name, source: before.source, version: resolved.version, agents: before.agents },
    resolved.files,
    true,
  );
  rmSync(join(registry.root, name, before.version), { recursive: true, force: true });
  return { before, after };
}

export async function repairSkillBundles(
  registry: Pick<SkillRegistry, "store" | "root" | "resolver" | "objects">,
  skills: readonly SkillPin[],
): Promise<string[]> {
  const { objects, store, root, resolver } = registry;
  if (!objects) return [];
  const workspaceId = await firstWorkspaceId(store);
  if (!workspaceId) return [];
  const reinstall: string[] = [];
  for (const skill of skills) {
    if (skill.removedAt !== null) continue;
    try {
      if (await readStoredBundle(objects, workspaceId, skill)) continue;
      const local = Bun.file(skillBundlePath(root, skill));
      const bytes = (await local.exists()) ? await local.bytes() : null;
      if (bytes && digest(bytes) === skill.sha256) {
        await objects.write(skillBundleKey(workspaceId, skill), bytes);
        continue;
      }
    } catch (error) {
      journalCaught(error, "skills.repairSkillBundles.storage");
      continue;
    }
    try {
      if (skill.source.kind === "upload") {
        reinstall.push(skill.name);
        continue;
      }
      const source =
        skill.source.kind === "git"
          ? { ...skill.source, ref: skill.version }
          : { ...skill.source, version: skill.version };
      const resolved = await resolver.resolve(source, AbortSignal.timeout(15_000));
      if (resolved.version !== skill.version)
        throw new SkillError("The pinned version is unavailable.");
      const bundle = await writeSkillBundle(resolved.files, {
        root,
        ...skill,
        durable: { objects, workspaceId },
      });
      await store.run((q) => repairSkillBundleSteps(q, skill, bundle));
    } catch (error) {
      journalCaught(error, "skills.repairSkillBundles.source");
      reinstall.push(skill.name);
    }
  }
  return reinstall;
}

export async function changeSkillAgents(
  registry: Pick<SkillRegistry, "store" | "now">,
  name: string,
  agents: readonly string[],
): Promise<{ before: SkillPin; after: SkillPin }> {
  return registry.store.transaction(function* (q) {
    const before = yield* activeSkillSteps(q, name);
    yield* setSkillAgentsSteps(q, name, skillAgents(q, agents, before.agents), registry.now);
    return { before, after: (yield* getSkillSteps(q, name))! };
  });
}

export async function removeSkill(
  registry: Pick<SkillRegistry, "store" | "now">,
  name: string,
): Promise<SkillPin> {
  return registry.store.transaction(function* (q) {
    yield* activeSkillSteps(q, name);
    yield* markSkillRemovedSteps(q, name, registry.now);
    return (yield* getSkillSteps(q, name))!;
  });
}

function* activeSkillSteps(q: Q, name: string) {
  const skill = yield* getSkillSteps(q, name);
  if (skill === null || skill.removedAt !== null)
    throw new SkillError(`No skill named ${name} is registered.`, 404);
  return skill;
}

function skillName(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .slice(0, 64);
}

function chooseName(requested: string | undefined, files: SkillFiles, fallback: string): string {
  const name = skillName(requested?.trim() || skillManifestName(files) || fallback);
  if (!validSkillName(name)) throw new SkillError("Name the skill with letters, digits, - or _.");
  return name;
}

async function pin(
  registry: SkillRegistry,
  skill: { name: string; source: SkillSource; version: string; agents: string[] },
  files: SkillFiles,
  replacing = false,
): Promise<SkillPin> {
  const { store } = registry;
  const existing = await store.run((q) => getSkillSteps(q, skill.name));
  if (!replacing && existing !== null && existing.removedAt === null)
    throw new SkillError(
      `A skill named ${skill.name} is already registered. Update it instead.`,
      409,
    );
  const { root, limit, objects } = registry;
  const workspaceId = objects && (await firstWorkspaceId(store));
  const durable = objects && workspaceId ? { objects, workspaceId } : undefined;
  const bundle = await writeSkillBundle(files, { ...skill, root, limit, durable });
  const saved = {
    ...skill,
    sha256: bundle.sha256,
    sizeBytes: bundle.sizeBytes,
    updatedAt: registry.now,
  };
  await store.run((q) => saveSkillSteps(q, saved));
  return (await store.run((q) => getSkillSteps(q, skill.name)))!;
}

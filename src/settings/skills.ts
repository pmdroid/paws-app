import { isWorkspaceAdmin } from "../workspace";
import {
  loadSettings,
  parseProjectSkillRoots,
  readProjectSkillRoots,
  writeProjectSkills,
  type ProjectSkills,
} from "../config";
import { journalCaught } from "../journal";
import {
  firstWorkspaceId,
  listSkillsSteps,
  SKILL_AGENTS,
  skillRolloutsSteps,
  type SkillPin,
  type SkillSource,
} from "../db";
import {
  addSkill,
  addSkills,
  addUploadedSkill,
  changeSkillAgents,
  findSkills,
  gitSource,
  readSkillSource,
  removeSkill,
  SKILL_BUNDLE_LIMIT,
  SkillError,
  updateSkill,
  type FoundSkill,
  type SkillRegistry,
  type SkillRequest,
  type SkillUpdates,
} from "../skills";
import { isRecord, json, localRequest, readJson, sameToken } from "./handler";
import { describeHook } from "./hooks";
import { readSkillUpload } from "./upload";

export const SKILL_SETTINGS_PATH = "/api/settings/skills";

export type SkillSettingsOptions = Pick<
  SkillRegistry,
  "store" | "root" | "objects" | "resolver" | "limit"
> & {
  home?: string;
  updates?: SkillUpdates;
  workspaceId?: string;
  csrfToken: string;
  trustedOrigin?: string;
  /** The signed-in member's workspace role. Absent on a local Paws without workspaces. */
  role?: string;
  /** Records every skill change in the audit history. */
  audit: (action: string, subject: string) => Promise<void>;
  now?: () => number;
};

const AGENT_NAMES: Record<string, string> = { claude: "Claude", codex: "Codex", grok: "Grok" };

/** `GET` lists the pins; `POST` adds (JSON or an uploaded folder), updates, re-scopes, or removes. */
export async function handleSkillSettingsRequest(
  request: Request,
  options: SkillSettingsOptions,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname !== SKILL_SETTINGS_PATH) return null;
  if (!localRequest(request, options.trustedOrigin))
    return json({ error: "Skill settings are only available on the local Paws origin" }, 403);
  if (options.role !== undefined && !isWorkspaceAdmin(options.role))
    return json({ error: "Only workspace admins can change skills." }, 403);
  const { store } = options;
  if (
    options.objects &&
    options.workspaceId &&
    options.workspaceId !== (await firstWorkspaceId(store))
  )
    return json({ error: "Skill settings are available in the primary workspace." }, 403);
  const listing = async (notice?: string, found?: FoundSkill[]) => {
    const skills = await store.run(listSkillsSteps);
    return json({
      skills,
      rollouts: await store.run((q) => skillRolloutsSteps(q, skills)),
      ...(options.updates ? { updates: await options.updates.available(skills) } : {}),
      agents: SKILL_AGENTS,
      limitBytes: options.limit ?? SKILL_BUNDLE_LIMIT,
      ...(options.home ? { projectRoots: readProjectSkillRoots(loadSettings(options.home)) } : {}),
      ...(notice ? { notice } : {}),
      ...(found ? { found } : {}),
    });
  };
  if (request.method === "GET") {
    const reinstall = await options.updates?.check(await store.run(listSkillsSteps));
    return await listing(
      reinstall?.length
        ? `Reinstall these skills to restore their bundles: ${reinstall.join(", ")}.`
        : undefined,
    );
  }
  const home = request.method === "PUT" ? options.home : undefined;
  if (request.method !== "POST" && home === undefined)
    return json({ error: "Method not allowed" }, 405);
  if (!sameToken(request.headers.get("x-paws-csrf"), options.csrfToken))
    return json({ error: "CSRF token missing" }, 403);
  if (home !== undefined) {
    let projects: ProjectSkills[];
    try {
      const body = await readJson(request);
      projects = parseProjectSkillRoots(isRecord(body) ? body.projectRoots : undefined);
    } catch (error) {
      journalCaught(error, "skills.handleSkillSettingsRequest.projectRoots", null);
      return json(
        { error: error instanceof Error ? error.message : "Invalid project skill roots" },
        400,
      );
    }
    await writeProjectSkills(home, projects);
    await options.audit(
      "settings.skill.project_roots",
      `Set project skill roots: ${projects.map(({ repo, root }) => `${repo} ${root}`).join(", ") || "none"}`,
    );
    return await listing("Saved project skill roots.");
  }
  const registry = {
    ...options,
    now: (options.now ?? Date.now)(),
    signal: request.signal,
  };
  try {
    const type = request.headers.get("content-type")?.split(";")[0]?.trim();
    if (type === "multipart/form-data") {
      const upload = await readSkillUpload(request, options.limit ?? SKILL_BUNDLE_LIMIT);
      const skill = await addUploadedSkill(registry, upload.folder, upload.files, upload);
      await options.audit("settings.skill.add", added(skill));
      return await listing(`Added ${skill.name} ${shortVersion(skill)}.`);
    }
    let body: unknown;
    try {
      body = await readJson(request);
    } catch (caughtError1) {
      journalCaught(caughtError1, "skills.handleSkillSettingsRequest.readJson", null);
      return json({ error: "Expected a JSON body of at most 128 KiB" }, 400);
    }
    if (!isRecord(body)) return json({ error: "Expected a JSON object" }, 400);
    const name = typeof body.name === "string" ? body.name.trim() : "";
    const agents = stringList(body.agents);
    switch (body.action) {
      case "find":
        return await listing(undefined, await findSkills(registry, parseSource(body.source)));
      case "add": {
        const paths = stringList(body.paths);
        if (paths) {
          const source = parseSource(body.source);
          const { skills, hooks } = await addSkills(registry, source, paths, {
            ...(agents ? { agents } : {}),
            hooks: stringList(body.hooks) ?? [],
          });
          for (const skill of skills) await options.audit("settings.skill.add", added(skill));
          for (const hook of hooks)
            await options.audit("settings.hook.add", `Added hook ${describeHook(hook)}`);
          const hookCount = hooks.length
            ? ` and ${hooks.length} hook${hooks.length === 1 ? "" : "s"}`
            : "";
          return await listing(
            `Added ${skills.map((skill) => `${skill.name} ${shortVersion(skill)}`).join(", ")}${hookCount}.`,
          );
        }
        const skill = await addSkill(registry, parseSource(body.source), {
          ...(name ? { name } : {}),
          ...(agents ? { agents } : {}),
        });
        await options.audit("settings.skill.add", added(skill));
        return await listing(`Added ${skill.name} ${shortVersion(skill)}.`);
      }
      case "update": {
        const { before, after } = await updateSkill(registry, name);
        if (before.version === after.version)
          return await listing(`${name} is already at the newest version, ${shortVersion(after)}.`);
        await options.audit(
          "settings.skill.update",
          `Updated skill ${name} ${shortVersion(before)} → ${shortVersion(after)}`,
        );
        return await listing(`Updated ${name} to ${shortVersion(after)}.`);
      }
      case "agents": {
        if (agents === undefined) return json({ error: "Choose the agents for this skill." }, 400);
        const { after } = await changeSkillAgents(registry, name, agents);
        await options.audit(
          "settings.skill.agents",
          `Skill ${name} now applies to ${agentList(after.agents)}`,
        );
        return await listing(`${name} now applies to ${agentList(after.agents)}.`);
      }
      case "remove": {
        const skill = await removeSkill(registry, name);
        await options.audit(
          "settings.skill.remove",
          `Removed skill ${name} ${shortVersion(skill)}`,
        );
        return await listing(`Removed ${name}. Runners uninstall it before their next run.`);
      }
      default:
        return json({ error: "Unknown skill action" }, 400);
    }
  } catch (error) {
    journalCaught(error, "skills.handleSkillSettingsRequest.trim", null);
    if (error instanceof SkillError) return json({ error: error.message }, error.status);
    return json({ error: "The skill could not be saved" }, 503);
  }
}

function parseSource(value: unknown): SkillRequest {
  if (typeof value === "string") return readSkillSource(value);
  if (!isRecord(value)) throw new SkillError("Choose an npm package or a git URL.");
  const text = (key: string) => {
    const field = value[key];
    return typeof field === "string" && field.trim() ? field.trim() : undefined;
  };
  const subfolder = text("subfolder");
  if (value.kind === "npm") {
    const name = text("package");
    if (name === undefined) throw new SkillError("Enter an npm package name.");
    const version = text("version");
    return {
      kind: "npm",
      package: name,
      ...(version ? { version } : {}),
      ...(subfolder ? { subfolder } : {}),
    };
  }
  if (value.kind === "git") {
    const url = text("url");
    if (url === undefined) throw new SkillError("Enter a git URL.");
    const ref = text("ref");
    const { path, ...source } = gitSource(url);
    return {
      ...source,
      ...(ref ? { ref } : path ? { path } : {}),
      ...(subfolder ? { subfolder } : {}),
    };
  }
  throw new SkillError("Choose an npm package or a git URL.");
}

function stringList(value: unknown): string[] | undefined {
  return Array.isArray(value) ? value.filter((item) => typeof item === "string") : undefined;
}

function added(skill: SkillPin): string {
  return `Added skill ${skill.name} ${shortVersion(skill)} from ${describeSource(skill.source)} for ${agentList(skill.agents)}`;
}

export function describeSource(source: SkillSource): string {
  if (source.kind === "npm")
    return `npm ${source.package}${source.subfolder ? `/${source.subfolder}` : ""}`;
  if (source.kind === "git")
    return `${source.url}${source.ref ? `#${source.ref}` : ""}${source.subfolder ? ` /${source.subfolder}` : ""}`;
  return `upload ${source.folder}`;
}

function shortVersion(skill: SkillPin): string {
  return skill.source.kind === "git" ? skill.version.slice(0, 7) : skill.version;
}

function agentList(agents: readonly string[]): string {
  return agents.map((agent) => AGENT_NAMES[agent] ?? agent).join(", ");
}

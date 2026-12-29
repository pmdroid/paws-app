import { send } from "../http-contract";
import { workflowContracts as routes } from "./http-contracts";
import { isWorkspaceAdmin } from "../workspace";
import { journalCaught } from "../journal";
import { randomUUID } from "node:crypto";
import {
  HOOK_EVENT_LABELS,
  HOOK_EVENTS,
  HOOK_TIMEOUT_DEFAULT_SECONDS,
  WORKSPACE_HOOK_LIMIT,
  workspaceHookProblem,
  type HookEvent,
  type WorkspaceHook,
} from "../core";
import {
  agentFacts,
  agentLabel,
  agentLabels,
  agentsWith,
  deleteHookSteps,
  listHooksSteps,
  listSkillsSteps,
  saveHookSteps,
  type Db,
} from "../db";
import {
  addUploadedSkill,
  SKILL_BUNDLE_LIMIT,
  SkillError,
  skillFile,
  type SkillResolver,
} from "../skills";
import { isRecord, json, localRequest, readJson, sameToken } from "./handler";
import { readSkillUpload } from "./upload";

export const HOOK_SETTINGS_PATH = "/api/settings/hooks";

export type HookSettingsOptions = {
  store: Db;
  csrfToken: string;
  trustedOrigin?: string;
  role?: string;
  audit: (action: string, subject: string) => Promise<void>;
  root?: string;
  resolver?: SkillResolver;
  limit?: number;
  now?: () => number;
};

type UploadedHook = { skill: string; path: string; command: string };

export async function handleHookSettingsRequest(
  request: Request,
  options: HookSettingsOptions,
): Promise<Response | null> {
  if (new URL(request.url).pathname !== HOOK_SETTINGS_PATH) return null;
  const op = routes.hooks;
  if (!localRequest(request, options.trustedOrigin))
    return send(op, 403, { error: "Hook settings are only available on the local Paws origin" });
  if (options.role !== undefined && !isWorkspaceAdmin(options.role))
    return send(op, 403, { error: "Only workspace admins can change hooks." });
  const { store } = options;
  const skills = async () =>
    (await store.run(listSkillsSteps))
      .filter((skill) => skill.removedAt === null)
      .map((skill) => ({ name: skill.name, agents: skill.agents }));
  const listing = async (notice?: string, uploaded?: UploadedHook) => {
    const body = {
      hooks: await store.run(listHooksSteps),
      events: HOOK_EVENTS.map((id) => ({ id, label: HOOK_EVENT_LABELS[id] })),
      skills: await skills(),
      limit: WORKSPACE_HOOK_LIMIT,
      limitBytes: options.limit ?? SKILL_BUNDLE_LIMIT,
      ...(notice ? { notice } : {}),
      ...(uploaded ? { uploaded } : {}),
    };
    return request.method === "POST" ? json(body) : send(op, 200, body);
  };
  if (request.method === "GET") return listing();
  if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
  if (!sameToken(request.headers.get("x-paws-csrf"), options.csrfToken))
    return json({ error: "CSRF token missing" }, 403);
  const type = request.headers.get("content-type")?.split(";")[0]?.trim();
  if (type === "multipart/form-data") {
    try {
      const uploaded = await uploadHook(request, options);
      await options.audit(
        "settings.skill.add",
        `Uploaded hook ${uploaded.path} as skill ${uploaded.skill}`,
      );
      return await listing(
        `Uploaded ${uploaded.skill}. Review the prefilled script path and command, then add the hook.`,
        uploaded,
      );
    } catch (error) {
      journalCaught(error, "hooks.handleHookSettingsRequest.upload", null);
      if (error instanceof SkillError) return json({ error: error.message }, error.status);
      return json({ error: "The hook could not be uploaded" }, 503);
    }
  }
  let body: unknown;
  try {
    body = await readJson(request);
  } catch (caughtError1) {
    journalCaught(caughtError1, "hooks.handleHookSettingsRequest.readJson", null);
    return json({ error: "Expected a JSON body of at most 128 KiB" }, 400);
  }
  if (!isRecord(body)) return json({ error: "Expected a JSON object" }, 400);
  if (body.action === "remove") {
    const id = body.id;
    const removed = typeof id === "string" ? await store.run((q) => deleteHookSteps(q, id)) : null;
    if (!removed) return json({ error: "That hook is already gone." }, 404);
    await options.audit("settings.hook.remove", `Removed hook ${describeHook(store, removed)}`);
    return listing("Removed the hook. Runs that already started keep it until they end.");
  }
  if (body.action !== "add") return json({ error: "Unknown hook action" }, 400);
  const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");
  const hook: WorkspaceHook = {
    id: `hook_${randomUUID().replaceAll("-", "")}`,
    event: text(body.event) as HookEvent,
    matcher: text(body.matcher) || null,
    command: text(body.command),
    timeoutSeconds:
      body.timeoutSeconds === undefined || body.timeoutSeconds === ""
        ? HOOK_TIMEOUT_DEFAULT_SECONDS
        : Number(body.timeoutSeconds),
    agents: Array.isArray(body.agents)
      ? body.agents.filter((agent) => typeof agent === "string")
      : agentsWith(store, "hooks"),
    skill: text(body.skill) || null,
  };
  const problem = workspaceHookProblem(hook);
  if (problem) return json({ error: problem }, 400);
  const unable = hook.agents.filter((agent) => !agentFacts(store, agent)?.hooks);
  if (unable.length)
    return json({ error: `Hooks do not run for ${agentLabels(store, unable)}.` }, 400);
  if (hook.skill !== null) {
    const skill = (await skills()).find((entry) => entry.name === hook.skill);
    if (!skill) return json({ error: `No registered skill is named ${hook.skill}.` }, 400);
    const missing = hook.agents.filter((agent) => !skill.agents.includes(agent));
    if (missing.length)
      return json(
        {
          error: `${hook.skill} is not installed for ${agentLabels(store, missing)}. Pick its agents.`,
        },
        400,
      );
  }
  const now = (options.now ?? Date.now)();
  const added = await store.transaction(function* (q) {
    if ((yield* listHooksSteps(q)).length >= WORKSPACE_HOOK_LIMIT) return false;
    yield* saveHookSteps(q, hook, now);
    return true;
  });
  if (!added)
    return json(
      { error: `Paws runs at most ${WORKSPACE_HOOK_LIMIT} hooks. Remove one first.` },
      409,
    );
  await options.audit("settings.hook.add", `Added hook ${describeHook(store, hook)}`);
  return listing(`Added the hook. Runs that start from now on get it.`);
}

async function uploadHook(request: Request, options: HookSettingsOptions): Promise<UploadedHook> {
  if (!options.root || !options.resolver)
    throw new SkillError("Hook uploads are not configured on this Paws server.", 503);
  const upload = await readSkillUpload(request, options.limit ?? SKILL_BUNDLE_LIMIT);
  if (upload.files.size !== 1) throw new SkillError("Choose one hook script to upload.");
  const [sourcePath, bytes] = upload.files.entries().next().value!;
  const path = `hooks/${sourcePath}`;
  if (/[\r\n]/.test(path)) throw new SkillError("The hook file name must stay on one line.");
  const command = `"$PAWS_SKILL_DIR/${path.replace(/[\\"$`]/g, (character) => `\\${character}`)}"`;
  if (command.length > 4096) throw new SkillError("The hook file name is too long.");
  const able = agentsWith(options.store, "hooks");
  const agents = upload.agents ?? able;
  if (agents.some((agent) => !able.includes(agent)))
    throw new SkillError(
      able.length
        ? `Hook scripts run only for ${new Intl.ListFormat("en").format(able.map((id) => agentLabel(options.store, id)))}.`
        : "No installed agent runs hook scripts.",
    );
  const manifest = new TextEncoder().encode(
    "---\ndescription: Workspace hook uploaded in Paws settings.\n---\n",
  );
  const skill = await addUploadedSkill(
    {
      store: options.store,
      root: options.root,
      resolver: options.resolver,
      now: (options.now ?? Date.now)(),
      signal: request.signal,
      ...(options.limit === undefined ? {} : { limit: options.limit }),
    },
    upload.folder,
    new Map([
      ["SKILL.md", manifest as Uint8Array & { executable?: true }],
      [path, skillFile(bytes, 0o700)],
    ]),
    {
      ...(upload.name ? { name: upload.name } : {}),
      agents,
    },
  );
  return { skill: skill.name, path, command };
}

export function describeHook(store: Db, hook: WorkspaceHook): string {
  const matcher = hook.matcher ? ` matching ${hook.matcher}` : "";
  const skill = hook.skill ? ` from skill ${hook.skill}` : "";
  return `${HOOK_EVENT_LABELS[hook.event].toLowerCase()}${matcher}: ${hook.command}${skill} for ${agentLabels(store, hook.agents)}`;
}

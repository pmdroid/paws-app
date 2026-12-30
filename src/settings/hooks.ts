import { send, readBody, ContractBodyError } from "../http-contract";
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
  type WorkspaceHook,
} from "../core";
import {
  agentFacts,
  agentLabels,
  agentsWith,
  deleteHookSteps,
  listHooksSteps,
  saveHookSteps,
  type Db,
} from "../db";
import { localRequest, sameToken } from "./handler";

export const HOOK_SETTINGS_PATH = "/api/settings/hooks";

export type HookSettingsOptions = {
  store: Db;
  csrfToken: string;
  trustedOrigin?: string;
  role?: string;
  audit: (action: string, subject: string) => Promise<void>;
  now?: () => number;
};

export async function handleHookSettingsRequest(
  request: Request,
  options: HookSettingsOptions,
): Promise<Response | null> {
  if (new URL(request.url).pathname !== HOOK_SETTINGS_PATH) return null;
  const op = request.method === "POST" ? routes.changeHooks : routes.hooks;
  if (!localRequest(request, options.trustedOrigin))
    return send(op, 403, { error: "Hook settings are only available on the local Paws origin" });
  if (options.role !== undefined && !isWorkspaceAdmin(options.role))
    return send(op, 403, { error: "Only workspace admins can change hooks." });
  const { store } = options;
  const listing = async (notice?: string) => {
    const body = {
      hooks: await store.run(listHooksSteps),
      events: HOOK_EVENTS.map((id) => ({ id, label: HOOK_EVENT_LABELS[id] })),
      limit: WORKSPACE_HOOK_LIMIT,
      ...(notice ? { notice } : {}),
    };
    return send(op, 200, body);
  };
  if (request.method === "GET") return listing();
  if (request.method !== "POST") return send(op, 405, { error: "Method not allowed" });
  if (!sameToken(request.headers.get("x-paws-csrf"), options.csrfToken))
    return send(op, 403, { error: "CSRF token missing" });
  let body;
  try {
    body = await readBody(routes.changeHooks, request, 128 * 1024);
  } catch (caughtError1) {
    if (caughtError1 instanceof ContractBodyError && caughtError1.issues.length) {
      const field = caughtError1.issues[0]?.path[0];
      if (field === "event") return send(op, 400, { error: "Choose when the hook runs." });
      return send(op, 400, {
        error: field === "action" ? "Unknown hook action" : "Expected a JSON object",
      });
    }

    journalCaught(caughtError1, "hooks.handleHookSettingsRequest.readJson", null);
    return send(op, 400, { error: "Expected a JSON body of at most 128 KiB" });
  }

  if (body.action === "remove") {
    const id = body.id;
    const removed = typeof id === "string" ? await store.run((q) => deleteHookSteps(q, id)) : null;
    if (!removed) return send(op, 404, { error: "That hook is already gone." });
    await options.audit("settings.hook.remove", `Removed hook ${describeHook(store, removed)}`);
    return listing("Removed the hook. Runs that already started keep it until they end.");
  }

  const hook: WorkspaceHook = {
    id: `hook_${randomUUID().replaceAll("-", "")}`,
    event: body.event,
    matcher: body.matcher?.trim() || null,
    command: body.command.trim(),
    timeoutSeconds:
      body.timeoutSeconds === undefined || body.timeoutSeconds === ""
        ? HOOK_TIMEOUT_DEFAULT_SECONDS
        : Number(body.timeoutSeconds),
    agents: body.agents ?? agentsWith(store, "hooks"),
  };
  const problem = workspaceHookProblem(hook);
  if (problem) return send(op, 400, { error: problem });
  const unable = hook.agents.filter((agent) => !agentFacts(store, agent)?.hooks);
  if (unable.length)
    return send(op, 400, { error: `Hooks do not run for ${agentLabels(store, unable)}.` });
  const now = (options.now ?? Date.now)();
  const added = await store.transaction(function* (q) {
    if ((yield* listHooksSteps(q)).length >= WORKSPACE_HOOK_LIMIT) return false;
    yield* saveHookSteps(q, hook, now);
    return true;
  });
  if (!added)
    return send(op, 409, {
      error: `Paws runs at most ${WORKSPACE_HOOK_LIMIT} hooks. Remove one first.`,
    });
  await options.audit("settings.hook.add", `Added hook ${describeHook(store, hook)}`);
  return listing(`Added the hook. Runs that start from now on get it.`);
}

export function describeHook(store: Db, hook: WorkspaceHook): string {
  const matcher = hook.matcher ? ` matching ${hook.matcher}` : "";
  return `${HOOK_EVENT_LABELS[hook.event].toLowerCase()}${matcher}: ${hook.command} for ${agentLabels(store, hook.agents)}`;
}

import { TASK_MODES, type TaskMode } from "../core";
import {
  connectedRepositoriesSteps,
  workspaceMemberSteps,
  type Db,
  type Q,
  type Steps,
} from "../db";
import { jsonResponse, readBoundedJson } from "../webhook-body";
import { canAct, type WorkspacePrincipal } from "../workspace";
import { saveAndStartWork, type StartRefusal } from "./start";

/**
 * `GET /api/work`: whether the signed-in person may start work, and the repositories and modes
 * the New work form offers. `POST /api/work`: save and start one work item from the form.
 */
export const WORK_API_PATH = "/api/work";

/** What the New work form needs before it is shown. */
export type WorkFormOptions = {
  canStart: boolean;
  /** Why the form is not offered, for a person who may not start work. */
  reason: string | null;
  /** Every repository the workspace connected, as `owner/repo`. */
  repositories: string[];
  modes: readonly TaskMode[];
};

/** The started item, with the key its session page opens at. */
export type StartedWork = { itemId: string; key: string; created: boolean };

const MAX_BODY = 64 * 1024;
const MAX_TEXT = 16_384;
const OBSERVER = "Observers can follow work in Paws but can't start it.";

export type WorkRequestOptions = {
  store: Db;
  principal: WorkspacePrincipal | undefined;
  now?: () => number;
};

/** The New work form's route, for a signed-in workspace member. Any other path returns null. */
export async function handleWorkRequest(
  request: Request,
  options: WorkRequestOptions,
): Promise<Response | null> {
  if (new URL(request.url).pathname !== WORK_API_PATH) return null;
  const { store, principal } = options;
  if (principal === undefined) return jsonResponse({ error: "Sign in to Paws." }, 401);
  if (request.method === "GET")
    return jsonResponse(await store.run((q) => workFormOptionsSteps(q, principal)));
  if (request.method !== "POST")
    return new Response(null, { status: 405, headers: { allow: "GET, POST" } });
  const allowed = await store.run((q) => startAllowedSteps(q, principal));
  if (allowed !== null) return jsonResponse({ error: allowed }, 403);
  const body = await readBoundedJson(request, MAX_BODY).catch(() => null);
  const input = workInput(body);
  if (typeof input === "string") return jsonResponse({ error: input }, 400);
  const result = await saveAndStartWork(store, {
    actor: { workspaceId: principal.workspaceId, userId: principal.userId },
    ...input,
    ...(options.now ? { now: options.now() } : {}),
  });
  if (!result.ok)
    return jsonResponse({ error: result.refusal.message }, refusalStatus(result.refusal));
  const started: StartedWork = {
    itemId: result.item.id,
    key: result.item.key,
    created: result.started,
  };
  return jsonResponse(started, result.started ? 201 : 200);
}

/**
 * Observers may follow work but not start it. The stored role allows `observer` while the typed
 * role names only admin and member, so the check reads the stored text.
 */
const isObserver = (role: string): boolean => role === "observer";

/** Null when the person may start work, else why not. */
function* startAllowedSteps(q: Q, principal: WorkspacePrincipal): Steps<string | null> {
  if (isObserver(principal.role)) return OBSERVER;
  const member = yield* workspaceMemberSteps(q, principal.workspaceId, principal.userId);
  if (member === null) return "Only members of this Paws workspace can start work.";
  if (isObserver(member.role)) return OBSERVER;
  const eligibility = canAct({ id: member.linearUserId ?? member.userId, member }, "delegate");
  return eligibility.allowed ? null : eligibility.reason;
}

function* workFormOptionsSteps(q: Q, principal: WorkspacePrincipal): Steps<WorkFormOptions> {
  const reason = yield* startAllowedSteps(q, principal);
  if (reason !== null) return { canStart: false, reason, repositories: [], modes: TASK_MODES };
  const repositories = yield* connectedRepositoriesSteps(q, principal.workspaceId);
  return { canStart: true, reason: null, repositories, modes: TASK_MODES };
}

type WorkInput = {
  idempotencyKey: string;
  title: string;
  brief: string;
  acceptanceCriteria: string | null;
  repository: string | null;
  mode: TaskMode;
};

/** The form's fields, or what is wrong with them. */
function workInput(body: unknown): WorkInput | string {
  if (typeof body !== "object" || body === null || Array.isArray(body))
    return "Send the New work form as JSON.";
  const field = (name: string): unknown => (body as Record<string, unknown>)[name];
  const text = (name: string): string | null | undefined => {
    const value = field(name);
    if (value === undefined || value === null) return null;
    return typeof value === "string" ? value : undefined;
  };
  const clientToken = text("clientToken");
  const title = text("title");
  const brief = text("brief");
  const acceptanceCriteria = text("acceptanceCriteria");
  const repository = text("repository");
  const mode = text("mode") ?? "code";
  if (!clientToken) return "Reload the dashboard and try again.";
  if (title === undefined || brief === undefined || acceptanceCriteria === undefined)
    return "Title, brief and acceptance criteria must be text.";
  if (repository === undefined || mode === undefined) return "Choose a repository and a mode.";
  if ((brief ?? "").length > MAX_TEXT)
    return `Keep the brief under ${MAX_TEXT.toLocaleString("en-US")} characters.`;
  if ((acceptanceCriteria ?? "").length > MAX_TEXT)
    return `Keep the acceptance criteria under ${MAX_TEXT.toLocaleString("en-US")} characters.`;
  if (!(TASK_MODES as readonly string[]).includes(mode)) return `Paws has no ${mode} mode.`;
  return {
    idempotencyKey: clientToken,
    title: title ?? "",
    brief: brief ?? "",
    acceptanceCriteria: acceptanceCriteria?.trim() ? acceptanceCriteria : null,
    repository: repository?.trim() ? repository.trim() : null,
    mode: mode as TaskMode,
  };
}

function refusalStatus(refusal: StartRefusal): number {
  if (refusal.reason === "invalid" || refusal.reason === "repository") return 400;
  if (refusal.reason === "actor") return 403;
  if (refusal.reason === "not_found") return 404;
  return 409;
}

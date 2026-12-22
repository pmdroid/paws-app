import { TASK_MODES, type TaskMode } from "../core";
import {
  auditWorkspaceAccessSteps,
  connectedRepositoriesSteps,
  workspaceMemberSteps,
  type Db,
  type Q,
  type Steps,
  type WorkspaceSession,
} from "../db";
import { setWorkRelationsSteps, type WorkRelationsRefusal } from "../intake";
import { journalCaught } from "../journal";
import { createBodyReader, jsonResponse, readBoundedJson } from "../webhook-body";
import { canAct, validWorkspaceCsrf, type WorkspacePrincipal } from "../workspace";
import { saveAndStartWork, saveWork, startWork, type StartRefusal } from "./start";

/**
 * `GET /api/work`: whether the signed-in person may start work, and the repositories and modes
 * the New work form offers. `POST /api/work`: save and start one work item from the form, sent as
 * JSON, or as a multipart form with the fields as JSON in `work` and the attached files in `file`.
 * A form with files answers 429 as `POST /api/work/files` does: with `retry-after` in seconds and
 * `{ error: "Too many uploads. Try again later." }` when its files would take the member past 120
 * in an hour, and with `retry-after: 5` and
 * `{ error: "Too many uploads at once. Try again in a few seconds." }` while 4 uploads are being
 * read. Neither saves or starts work.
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

type Form = Awaited<ReturnType<Request["formData"]>>;

type Member = { workspaceId: string; userId: string };

/**
 * Where the New work form's files go. `admit` takes an upload slot before the form is read;
 * `check` counts and reads the form's `file` fields before the work is saved; `keep` stores them
 * on the saved item, before it starts. Each answers why not, if not; `retryAfterSeconds` marks a
 * refusal for the upload rate or the slots.
 */
export type WorkFormFiles = {
  admit(
    request: Request,
    member: Member,
    maxBytes: number,
  ): { ok: true; release(): void } | { ok: false; error: string; retryAfterSeconds: number };
  check(
    form: Form,
    member: Member,
  ): Promise<
    | {
        ok: true;
        keep(itemId: string, userId: string, now?: number): Promise<string | null>;
      }
    | { ok: false; error: string; retryAfterSeconds?: number }
  >;
};

export type WorkRequestOptions = {
  store: Db;
  principal: WorkspacePrincipal | undefined;
  /** Without it the form takes no files. */
  files?: WorkFormFiles;
  now?: () => number;
};

/** A form with files: room for 15 MiB of files and the fields beside them. */
const MAX_FORM = 16 * 1024 * 1024 + MAX_BODY;
/** Forms with files read at once, and the bytes they may hold in memory together. */
const readForm = createBodyReader({ slots: 4, maxBufferedBytes: 4 * MAX_FORM });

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
  const multipart = /^multipart\/form-data\b/i.test(request.headers.get("content-type") ?? "");
  if (multipart) return startWithFiles(request, options, principal);
  const body = await readBoundedJson(request, MAX_BODY).catch(() => null);
  const input = workInput(body);
  if (typeof input === "string") return jsonResponse({ error: input }, 400);
  const result = await saveAndStartWork(store, {
    actor: { workspaceId: principal.workspaceId, userId: principal.userId },
    ...input,
    ...(options.now ? { now: options.now() } : {}),
  });
  return startedResponse(result);
}

/**
 * The form with files. The files are checked first, then the work is saved, the files are kept
 * on it and only then is it started, so its first turn already has them. A retry with the same
 * client token finds the saved item and its files, and starts it.
 */
async function startWithFiles(
  request: Request,
  options: WorkRequestOptions,
  principal: WorkspacePrincipal,
): Promise<Response> {
  const admitted = options.files?.admit(request, principal, MAX_FORM);
  if (admitted && !admitted.ok) return tooManyUploads(admitted.error, admitted.retryAfterSeconds);
  try {
    return await startFromForm(request, options, principal);
  } finally {
    admitted?.release();
  }
}

function tooManyUploads(error: string, retryAfterSeconds: number): Response {
  return Response.json(
    { error },
    {
      status: 429,
      headers: { "cache-control": "no-store", "retry-after": String(retryAfterSeconds) },
    },
  );
}

async function startFromForm(
  request: Request,
  options: WorkRequestOptions,
  principal: WorkspacePrincipal,
): Promise<Response> {
  const body = await readForm(request, MAX_FORM, 60_000);
  if (body instanceof Response)
    return jsonResponse(
      {
        error:
          body.status === 413
            ? "The files are too large to send at once."
            : "Send the New work form again.",
      },
      body.status,
    );
  let form: Form;
  try {
    form = await new Response(body, {
      headers: { "content-type": request.headers.get("content-type") ?? "" },
    }).formData();
  } catch (error) {
    journalCaught(error, "work-start.http.startWithFiles", null);
    return jsonResponse({ error: "Send the New work form again." }, 400);
  }
  const work = form.get("work");
  let fields: unknown = null;
  try {
    fields = typeof work === "string" && work.length <= MAX_BODY ? JSON.parse(work) : null;
  } catch (error) {
    journalCaught(error, "work-start.http.startWithFiles.json", null);
  }
  const input = workInput(fields);
  if (typeof input === "string") return jsonResponse({ error: input }, 400);
  if (!options.files && form.getAll("file").length > 0)
    return jsonResponse({ error: "This Paws has no place to keep files." }, 503);
  const files = options.files ? await options.files.check(form, principal) : null;
  if (files && !files.ok)
    return files.retryAfterSeconds === undefined
      ? jsonResponse({ error: files.error }, 400)
      : tooManyUploads(files.error, files.retryAfterSeconds);
  const actor = { workspaceId: principal.workspaceId, userId: principal.userId };
  const now = options.now?.();
  const saved = await saveWork(options.store, {
    actor,
    ...input,
    needsApproval: false,
    ...(now !== undefined ? { now } : {}),
  });
  if (!saved.ok)
    return jsonResponse({ error: saved.refusal.message }, refusalStatus(saved.refusal));
  if (files && saved.start.startedAt === null) {
    const kept = await files.keep(saved.item.id, principal.userId, now);
    if (kept !== null) return jsonResponse({ error: kept }, 400);
  }
  const result = await startWork(options.store, {
    actor,
    itemId: saved.item.id,
    expectedVersion: saved.start.version,
    ...(now !== undefined ? { now } : {}),
  });
  return startedResponse(result);
}

function startedResponse(result: Awaited<ReturnType<typeof startWork>>): Response {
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

export const WORK_RELATIONS_API_PATH = "/api/work/relations";
export type WorkRelationsAccess = {
  principal: WorkspacePrincipal;
  session: WorkspaceSession;
  origin: string;
  sessionIds: readonly string[];
};
const RELATION_REFUSALS: Record<WorkRelationsRefusal, [number, string]> = {
  not_found: [404, "Paws has no such work in this workspace."],
  actor: [403, "Only active workspace members can change relationships."],
  work_finished: [409, "Finished work can't change its relationships."],
  dependency_cycle: [409, "These blockers would make a cycle."],
  too_many_dependencies: [400, "A work item can wait for at most 20 others."],
  managed_relation: [409, "This relationship is managed by an issue source or split."],
  parent_cycle: [409, "A work item can't be its own parent or join a group below it."],
  stale_version: [409, "The work changed after you looked at it. Check it again first."],
  unsafe_change: [409, "The work is in progress and can't change its relationships safely."],
};
export function createWorkRelationsRoute(options: { db: Db; now?: () => number }) {
  const now = options.now ?? Date.now;
  return async (request: Request, access: WorkRelationsAccess | undefined) => {
    if (new URL(request.url).pathname !== WORK_RELATIONS_API_PATH) return null;
    if (!access) return jsonResponse({ error: "Sign in to Paws." }, 401);
    if (request.method !== "PUT")
      return new Response(null, { status: 405, headers: { allow: "PUT" } });
    const { principal } = access;
    if (
      request.headers.get("origin") !== access.origin ||
      !validWorkspaceCsrf(request, access.session)
    ) {
      await options.db.run((q) =>
        auditWorkspaceAccessSteps(q, {
          workspaceId: principal.workspaceId,
          userId: principal.userId,
          action: "access.denied",
          subject: WORK_RELATIONS_API_PATH,
          now: now(),
        }),
      );
      return jsonResponse({ error: "A valid CSRF token is required." }, 403);
    }
    const ok = (v: unknown): v is string =>
      typeof v === "string" && v.length > 0 && v.length <= 200;
    const raw = await readBoundedJson(request, 16 * 1024).catch(() => null);
    if (!raw || typeof raw !== "object" || Array.isArray(raw))
      return jsonResponse({ error: "Send the relationships as JSON." }, 400);
    const { key, version, dependsOn, parentKey } = raw as Record<string, unknown>;
    if (
      !ok(key) ||
      typeof version !== "number" ||
      !Number.isInteger(version) ||
      version < 0 ||
      !Array.isArray(dependsOn) ||
      !dependsOn.every(ok) ||
      (parentKey !== null && !ok(parentKey))
    )
      return jsonResponse({ error: "Send key, version, blockers and parentKey." }, 400);
    const result = await options.db.transaction((q) =>
      setWorkRelationsSteps(q, {
        workspaceId: principal.workspaceId,
        userId: principal.userId,
        sessionIds: access.sessionIds,
        key,
        version,
        dependsOn,
        parentKey,
        now: now(),
      }),
    );
    if (!result.ok) {
      const [status, error] = RELATION_REFUSALS[result.reason];
      return jsonResponse({ error, reason: result.reason }, status);
    }
    return jsonResponse({ ...result });
  };
}

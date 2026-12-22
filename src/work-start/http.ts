import { TASK_MODES, ulid, type TaskMode } from "../core";
import {
  connectedRepositoriesSteps,
  connectedRepositorySteps,
  deleteWorkTemplateSteps,
  insertWorkTemplateSteps,
  proposalVisibleSteps,
  proposedWorkSteps,
  updateWorkTemplateSteps,
  workspaceMemberSteps,
  workStartForKeySteps,
  workTemplateSteps,
  workTemplatesForUserSteps,
  type Db,
  type Q,
  type Steps,
  type WorkItemRecord,
  type WorkStartRecord,
  type WorkTemplateFields,
  type WorkTemplateRecord,
  type WorkspaceSession,
} from "../db";
import { journalCaught } from "../journal";
import { createBodyReader, jsonResponse, readBoundedJson } from "../webhook-body";
import { canAct, validWorkspaceCsrf, type WorkspacePrincipal } from "../workspace";
import {
  dismissWork,
  reviseWork,
  saveAndStartWork,
  saveWork,
  startWork,
  type SaveWorkInput,
  type StartRefusal,
  type StartWorkResult,
} from "./start";

/**
 * `GET /api/work`: whether the signed-in person may start work, and the repositories and modes
 * the New work form offers. `POST /api/work`: save and start one work item from the form, sent as
 * JSON, or as a multipart form with the fields as JSON in `work` and the attached files in `file`.
 * A form with files answers 429 as `POST /api/work/files` does: with `retry-after` in seconds and
 * `{ error: "Too many uploads. Try again later." }` when its files would take the member past 120
 * in an hour, and with `retry-after: 5` and
 * `{ error: "Too many uploads at once. Try again in a few seconds." }` while 4 uploads are being
 * read. Neither saves or starts work.
 * `/api/work/proposals` lists, saves, revises, starts and dismisses saved proposals.
 * `/api/work/templates` lists and saves the caller's brief templates and
 * `/api/work/templates/:id` updates and removes them.
 */
export const WORK_API_PATH = "/api/work";
export const WORK_PROPOSALS_PATH = "/api/work/proposals";
export const WORK_TEMPLATES_PATH = "/api/work/templates";

const WORK_TEMPLATE_ROUTE = /^\/api\/work\/templates\/([a-z0-9_-]+)$/i;
const TEMPLATE_NOT_FOUND = "Paws has no such template in this workspace.";
const MAX_NAME = 200;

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
  remove?(itemId: string): Promise<number>;
};

export type WorkRequestOptions = {
  store: Db;
  principal: WorkspacePrincipal | undefined;
  session?: WorkspaceSession;
  sessionIds?: readonly string[];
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
  const path = new URL(request.url).pathname;
  if (path === WORK_PROPOSALS_PATH) return handleProposalsRequest(request, options);
  if (path === WORK_TEMPLATES_PATH || path.startsWith(`${WORK_TEMPLATES_PATH}/`))
    return handleTemplatesRequest(request, options);
  if (path !== WORK_API_PATH) return null;
  const { store, principal } = options;
  if (principal === undefined) return jsonResponse({ error: "Sign in to Paws." }, 401);
  if (request.method === "GET")
    return jsonResponse(await store.run((q) => workFormOptionsSteps(q, principal)));
  if (request.method !== "POST")
    return new Response(null, { status: 405, headers: { allow: "GET, POST" } });
  if (!csrfAllowed(request, options)) return deniedWrite();
  const allowed = await store.run((q) => startAllowedSteps(q, principal));
  if (allowed !== null) return deniedWrite(allowed);
  const multipart = /^multipart\/form-data\b/i.test(request.headers.get("content-type") ?? "");
  if (multipart) return startWithFiles(request, options, principal);
  const body = await readBoundedJson(request, MAX_BODY).catch(() => null);
  const input = workInput(body);
  if (typeof input === "string") return jsonResponse({ error: input }, 400);
  const result = await saveAndStartWork(store, {
    actor: { workspaceId: principal.workspaceId, userId: principal.userId },
    ...input,
    idempotencyKey: await immediateKeyFor(store, principal.workspaceId, input.idempotencyKey),
    ...(options.now ? { now: options.now() } : {}),
  });
  return startedResponse(result);
}

/** Keeps in-flight uploads unlisted and makes JSON and multipart retries share one key. */
function immediateKey(clientToken: string): string {
  return `form-files:${clientToken}`;
}

/**
 * Internal key prefixes that are never a legacy raw client token. A raw fallback must not start
 * a saved proposal, an MCP item or another keyed start whose key the caller happens to name.
 */
function internalStartKey(key: string): boolean {
  return (
    key.startsWith("form-files:") ||
    key.startsWith("proposal:") ||
    key.startsWith("mcp:") ||
    key.startsWith("session.start_fresh:")
  );
}

/**
 * The key of an immediate start, falling back to a legacy raw client token stored before the
 * prefixed key existed, so a retry across deployment still starts the same item once.
 */
async function immediateKeyFor(store: Db, workspaceId: string, clientToken: string) {
  const key = immediateKey(clientToken);
  if (await store.run((q) => workStartForKeySteps(q, workspaceId, key))) return key;
  if (
    !internalStartKey(clientToken) &&
    (await store.run((q) => workStartForKeySteps(q, workspaceId, clientToken)))
  )
    return clientToken;
  return key;
}

/** Keeps a saved proposal's key out of the immediate-start key space. */
function proposalKey(clientToken: string): string {
  return `proposal:${clientToken}`;
}

function csrfAllowed(request: Request, options: WorkRequestOptions): boolean {
  return options.session === undefined || validWorkspaceCsrf(request, options.session);
}

function deniedWrite(error = "A valid CSRF token is required."): Response {
  return jsonResponse({ error }, 403);
}

function proposalView(item: WorkItemRecord, start: WorkStartRecord) {
  const brief = item.brief?.issue;
  return {
    itemId: item.id,
    key: item.key,
    version: start.version,
    title: item.title,
    brief: brief?.description ?? "",
    acceptanceCriteria: brief?.acceptanceCriteria ?? null,
    repository: start.repository,
    mode: start.mode,
  };
}

type ProposalFields = Partial<
  Pick<SaveWorkInput, "title" | "brief" | "acceptanceCriteria" | "repository" | "mode">
>;

function proposalFields(raw: unknown): ProposalFields | string {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    return "Send the proposal fields as an object.";
  const value = raw as Record<string, unknown>;
  const fields: ProposalFields = {};
  for (const key of ["title", "brief", "acceptanceCriteria", "repository", "mode"] as const) {
    if (!(key in value)) continue;
    const entry = value[key];
    if (entry !== null && typeof entry !== "string") return `The ${key} must be text.`;
    if (key === "mode") {
      if (!(TASK_MODES as readonly string[]).includes(entry as string))
        return `Paws has no ${entry} mode.`;
      fields.mode = entry as TaskMode;
    } else if (key === "title" || key === "brief") {
      if (typeof entry !== "string") return `The ${key} must be text.`;
      fields[key] = entry;
    } else fields[key] = entry?.trim() ? (key === "repository" ? entry.trim() : entry) : null;
  }
  if (Object.keys(fields).length === 0) return "Send the fields to change.";
  return (fields.brief ?? "").length > MAX_TEXT ||
    (fields.acceptanceCriteria ?? "").length > MAX_TEXT
    ? `Keep the brief and acceptance criteria under ${MAX_TEXT.toLocaleString("en-US")} characters.`
    : fields;
}

async function handleProposalsRequest(
  request: Request,
  options: WorkRequestOptions,
): Promise<Response | null> {
  const { store, principal } = options;
  if (principal === undefined) return jsonResponse({ error: "Sign in to Paws." }, 401);
  const method = request.method;
  if (method !== "GET" && method !== "POST")
    return new Response(null, { status: 405, headers: { allow: "GET, POST" } });
  if (method === "POST" && !csrfAllowed(request, options)) return deniedWrite();
  const allowed = await store.run((q) => startAllowedSteps(q, principal));
  if (allowed !== null)
    return method === "POST" ? deniedWrite(allowed) : jsonResponse({ error: allowed }, 403);
  const sessionIds = options.sessionIds ?? [];
  if (method === "GET")
    return jsonResponse({
      proposals: await store.run(function* (q) {
        const rows = yield* proposedWorkSteps(q, principal.workspaceId);
        const visible = [];
        for (const row of rows)
          if (yield* proposalVisibleSteps(q, row.itemId, sessionIds)) visible.push(row);
        return visible;
      }),
    });
  const body = await readBoundedJson(request, MAX_BODY).catch(() => null);
  if (typeof body !== "object" || body === null || Array.isArray(body))
    return jsonResponse({ error: "Send the proposal as JSON." }, 400);
  const record = body as Record<string, unknown>;
  const action = record["action"];
  if (action !== undefined && action !== "revise" && action !== "start" && action !== "dismiss")
    return jsonResponse({ error: "Choose revise, start or dismiss." }, 400);
  const itemId = record["itemId"];
  const actor = { workspaceId: principal.workspaceId, userId: principal.userId };
  const now = options.now?.();
  const nowField = now !== undefined ? { now } : {};
  if (itemId === undefined) {
    if (action !== undefined) return jsonResponse({ error: "Send the proposal to change." }, 400);
    const input = workInput(record);
    if (typeof input === "string") return jsonResponse({ error: input }, 400);
    const saved = await saveWork(store, {
      actor,
      ...input,
      idempotencyKey: proposalKey(input.idempotencyKey),
      needsApproval: true,
      ...nowField,
    });
    if (!saved.ok)
      return jsonResponse({ error: saved.refusal.message }, refusalStatus(saved.refusal));
    if (
      !saved.created &&
      !(await store.run((q) => proposalVisibleSteps(q, saved.item.id, sessionIds)))
    )
      return jsonResponse({ error: "Paws has no such work in this workspace." }, 404);
    return jsonResponse(proposalView(saved.item, saved.start), saved.created ? 201 : 200);
  }
  const version = record["version"];
  if (typeof itemId !== "string" || itemId.length === 0)
    return jsonResponse({ error: "Send the proposal to change." }, 400);
  if (typeof version !== "number" || !Number.isInteger(version) || version < 0)
    return jsonResponse({ error: "Send the version you saw." }, 400);
  if (action !== "revise" && action !== "start" && action !== "dismiss")
    return jsonResponse({ error: "Choose revise, start or dismiss." }, 400);
  if (!(await store.run((q) => proposalVisibleSteps(q, itemId, sessionIds))))
    return jsonResponse({ error: "Paws has no such work in this workspace." }, 404);
  const refused = (result: Extract<StartWorkResult, { ok: false }>) =>
    jsonResponse({ error: result.refusal.message }, refusalStatus(result.refusal));
  if (action === "revise") {
    const fields = proposalFields(record["fields"] !== undefined ? record["fields"] : record);
    if (typeof fields === "string") return jsonResponse({ error: fields }, 400);
    const revised = await reviseWork(store, {
      actor,
      itemId,
      expectedVersion: version,
      ...fields,
      ...nowField,
    });
    return revised.ok ? jsonResponse(proposalView(revised.item, revised.start)) : refused(revised);
  }
  if (action === "start") {
    const started = await startWork(store, {
      actor,
      itemId,
      expectedVersion: version,
      fromDashboardProposals: true,
      ...nowField,
    });
    return started.ok
      ? jsonResponse(proposalView(started.item, started.start), started.started ? 201 : 200)
      : refused(started);
  }
  const dismissed = await dismissWork(store, {
    actor,
    itemId,
    expectedVersion: version,
    requireProposer: true,
    ...nowField,
  });
  if (!dismissed.ok) return refused(dismissed);
  if (options.files?.remove) await options.files.remove(itemId);
  return jsonResponse(proposalView(dismissed.item, dismissed.start));
}

/** One saved template as the New work form receives it, with current repository access rechecked. */
export type WorkTemplateView = {
  id: string;
  name: string;
  title: string;
  brief: string;
  acceptanceCriteria: string | null;
  repository: string | null;
  mode: TaskMode;
};

function templateView(row: WorkTemplateRecord, connected: ReadonlySet<string>): WorkTemplateView {
  return {
    id: row.id,
    name: row.name,
    title: row.title,
    brief: row.brief,
    acceptanceCriteria: row.acceptanceCriteria,
    repository:
      row.repository !== null && connected.has(row.repository.toLowerCase())
        ? row.repository
        : null,
    mode: (TASK_MODES as readonly string[]).includes(row.mode) ? row.mode : "code",
  };
}

function templateFields(
  raw: unknown,
  existing: WorkTemplateRecord | null,
): WorkTemplateFields | string {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    return "Send the template as JSON.";
  const value = raw as Record<string, unknown>;
  const nameRaw = "name" in value ? value["name"] : existing?.name;
  if (typeof nameRaw !== "string") return "The name must be text.";
  const name = nameRaw.trim();
  if (name.length === 0) return "Add a template name.";
  if (name.length > MAX_NAME) return `Keep the template name under ${MAX_NAME} characters.`;
  const titleRaw = "title" in value ? value["title"] : existing?.title;
  if (typeof titleRaw !== "string") return "The title must be text.";
  const title = titleRaw.trim();
  if (title.length === 0) return "Add a title.";
  if (title.length > MAX_NAME) return `Keep the title under ${MAX_NAME} characters.`;
  const briefRaw = "brief" in value ? value["brief"] : existing?.brief;
  if (typeof briefRaw !== "string") return "The brief must be text.";
  const brief = briefRaw.trim();
  if (brief.length === 0) return "Describe the work in the brief.";
  if (brief.length > MAX_TEXT)
    return `Keep the brief under ${MAX_TEXT.toLocaleString("en-US")} characters.`;
  const criteriaRaw =
    "acceptanceCriteria" in value
      ? value["acceptanceCriteria"]
      : "criteria" in value
        ? value["criteria"]
        : (existing?.acceptanceCriteria ?? null);
  if (criteriaRaw !== null && typeof criteriaRaw !== "string")
    return "The acceptance criteria must be text.";
  const acceptanceCriteria =
    typeof criteriaRaw === "string" && criteriaRaw.trim().length > 0 ? criteriaRaw.trim() : null;
  if ((acceptanceCriteria ?? "").length > MAX_TEXT)
    return `Keep the acceptance criteria under ${MAX_TEXT.toLocaleString("en-US")} characters.`;
  const repositoryRaw =
    "repository" in value ? value["repository"] : (existing?.repository ?? null);
  if (repositoryRaw !== null && typeof repositoryRaw !== "string")
    return "The repository must be text.";
  const repository =
    typeof repositoryRaw === "string" && repositoryRaw.trim() ? repositoryRaw.trim() : null;
  const modeRaw = "mode" in value ? value["mode"] : (existing?.mode ?? "code");
  if (typeof modeRaw !== "string" || !(TASK_MODES as readonly string[]).includes(modeRaw))
    return `Paws has no ${String(modeRaw)} mode.`;
  return {
    name,
    title,
    brief,
    acceptanceCriteria,
    repository,
    mode: modeRaw as TaskMode,
  };
}

async function handleTemplatesRequest(
  request: Request,
  options: WorkRequestOptions,
): Promise<Response> {
  const path = new URL(request.url).pathname;
  const collection = path === WORK_TEMPLATES_PATH;
  const match = collection ? null : WORK_TEMPLATE_ROUTE.exec(path);
  const { store, principal } = options;
  if (principal === undefined) return jsonResponse({ error: "Sign in to Paws." }, 401);
  if (!collection && match === null) return jsonResponse({ error: TEMPLATE_NOT_FOUND }, 404);
  const templateId = match ? decodeURIComponent(match[1]!) : null;
  const method = request.method;
  const methods = collection ? "GET, POST" : "PUT, DELETE";
  if (collection ? method !== "GET" && method !== "POST" : method !== "PUT" && method !== "DELETE")
    return new Response(null, { status: 405, headers: { allow: methods } });
  if (method !== "GET" && !csrfAllowed(request, options)) return deniedWrite();
  const allowed = await store.run((q) => startAllowedSteps(q, principal));
  if (allowed !== null)
    return method === "GET" ? jsonResponse({ error: allowed }, 403) : deniedWrite(allowed);
  const actor = { workspaceId: principal.workspaceId, userId: principal.userId };
  if (collection && method === "GET") {
    const templates = await store.run(function* (q) {
      const connected = yield* connectedRepositoriesSteps(q, principal.workspaceId);
      const names = new Set(connected.map((name) => name.toLowerCase()));
      const rows = yield* workTemplatesForUserSteps(q, principal.workspaceId, principal.userId);
      return rows.map((row) => templateView(row, names));
    });
    return jsonResponse({ templates });
  }
  if (!collection && method === "DELETE") {
    const removed = await store.run((q) =>
      deleteWorkTemplateSteps(q, { ...actor, id: templateId! }),
    );
    return removed ? jsonResponse({ ok: true }) : jsonResponse({ error: TEMPLATE_NOT_FOUND }, 404);
  }
  let existing =
    templateId === null
      ? null
      : await store.run((q) =>
          workTemplateSteps(q, principal.workspaceId, principal.userId, templateId),
        );
  if (templateId !== null && existing === null)
    return jsonResponse({ error: TEMPLATE_NOT_FOUND }, 404);
  if (existing !== null && existing.repository !== null) {
    const repository = existing.repository;
    const connected = await store.run((q) =>
      connectedRepositorySteps(q, principal.workspaceId, repository),
    );
    if (connected === null) existing = { ...existing, repository: null };
  }
  const body = await readBoundedJson(request, MAX_BODY).catch(() => null);
  const fields = templateFields(body, existing);
  if (typeof fields === "string") return jsonResponse({ error: fields }, 400);
  const now = options.now?.() ?? Date.now();
  const result = await store.run(function* (q) {
    let repository = fields.repository;
    if (repository !== null) {
      const binding = yield* connectedRepositorySteps(q, principal.workspaceId, repository);
      if (binding === null)
        return {
          ok: false as const,
          error: `${repository} is not a repository this workspace has connected.`,
        };
      repository = `${binding.owner}/${binding.repo}`;
    }
    if (templateId === null) {
      const row = yield* insertWorkTemplateSteps(q, {
        ...fields,
        repository,
        id: ulid(now),
        ...actor,
        now,
      });
      return { ok: true as const, row };
    }
    const row = yield* updateWorkTemplateSteps(q, {
      ...fields,
      repository,
      id: templateId,
      ...actor,
      now,
    });
    return row === null
      ? { ok: false as const, error: TEMPLATE_NOT_FOUND, missing: true as const }
      : { ok: true as const, row };
  });
  if (!result.ok) return jsonResponse({ error: result.error }, "missing" in result ? 404 : 400);
  const connected = new Set<string>();
  if (result.row.repository !== null) connected.add(result.row.repository.toLowerCase());
  return jsonResponse(templateView(result.row, connected), templateId === null ? 201 : 200);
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
    idempotencyKey: await immediateKeyFor(
      options.store,
      principal.workspaceId,
      input.idempotencyKey,
    ),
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

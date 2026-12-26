import {
  PROPOSED_PRIORITIES,
  TASK_MODES,
  ulid,
  type ProposedPriority,
  type TaskMode,
  repositoryIdOf,
} from "../core";
import {
  auditWorkspaceAccessSteps,
  connectedRepositoriesSteps,
  connectedRepositorySteps,
  deleteWorkTemplateSteps,
  insertWorkTemplateSteps,
  listLocalRepositoriesSteps,
  lockWorkTemplateMemberSteps,
  proposalVisibleSteps,
  proposedWorkSteps,
  storedWorkspaceModeSteps,
  updateWorkTemplateSteps,
  viewerSetupFactsSteps,
  workspaceMemberSteps,
  workspaceMemberNamesSteps,
  workStartForKeySteps,
  filedIssueOriginsSteps,
  ITEM_DEPENDENCY,
  workTemplateExistsSteps,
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
import { setWorkRelationsSteps, type WorkRelationsRefusal } from "../intake";
import { journalCaught } from "../journal";
import { createBodyReader, jsonResponse, readBoundedJson } from "../webhook-body";
import { canAct, validWorkspaceCsrf, type WorkspacePrincipal } from "../workspace";
import {
  codeWorkRefusalSteps,
  dismissWork,
  reviseWork,
  saveAndStartWork,
  saveWork,
  startWork,
  type SaveWorkInput,
  type StartRefusal,
  type StartWorkResult,
} from "./start";
import {
  createWorkSchedule,
  listWorkSchedules,
  scheduleView,
  updateWorkSchedule,
} from "./schedules";

/* Why: `GET /api/work`: whether the signed-in person may start work, and the repositories and modes the New work form offers. `POST /api/work`: save and start one work item from the form, sent as JSON, or as a multipart form with the fields as JSON in `work` and the attached files in `file`. A form with files answers 429 as `POST /api/work/files` does: with `retry-after` in seconds and `{ error: "Too many uploads. Try again later." }` when its files would take the member past 120 in an hour, and with `retry-after: 5` and `{ error: "Too many uploads at once. Try again in a few seconds." }` while 4 uploads are being read. Neither saves or starts work. `/api/work/proposals` lists, saves, revises, starts and dismisses saved proposals. `/api/work/templates` lists and saves the caller's brief templates and `/api/work/templates/:id` updates and removes them. */
export const WORK_API_PATH = "/api/work";
export const WORK_PROPOSALS_PATH = "/api/work/proposals";
export const WORK_TEMPLATES_PATH = "/api/work/templates";

const WORK_TEMPLATE_ROUTE = /^\/api\/work\/templates\/([a-z0-9_-]+)$/i;
const TEMPLATE_NOT_FOUND = "Paws has no such template in this workspace.";
const MAX_NAME = 200;
export const WORK_SCHEDULES_PATH = "/api/work/schedules";

export function isWorkSchedulesPath(path: string): boolean {
  return path === WORK_SCHEDULES_PATH || path.startsWith(`${WORK_SCHEDULES_PATH}/`);
}

/* Invariant: What the New work form needs before it is shown. */
export type WorkFormOptions = {
  canStart: boolean;
  reason: string | null;
  repositories: string[];
  modes: readonly TaskMode[];
  /* Invariant: Only on a local Paws. `codeRefusal` says why code work can't be offered, `missing` what the work still needs to run, and `empty` whether nothing was ever saved or started. */
  local?: {
    codeRefusal: string | null;
    missing: readonly WorkRunNeed[];
    empty: boolean;
    /* Security: Without the path, which only Paws itself needs. */
    folders: readonly { id: string; name: string; branch: string }[];
  };
};

export type WorkRunNeed = "agent" | "machine";

export type StartedWork = { itemId: string; key: string; created: boolean };

const MAX_BODY = 64 * 1024;
const MAX_TEXT = 16_384;
const OBSERVER = "Observers can follow work in Paws but can't start it.";

type Form = Awaited<ReturnType<Request["formData"]>>;

type Member = { workspaceId: string; userId: string };

/* Invariant: Where the New work form's files go. `admit` takes an upload slot before the form is read; `check` counts and reads the form's `file` fields before the work is saved; `keep` stores them on the saved item, before it starts. Each answers why not, if not; `retryAfterSeconds` marks a refusal for the upload rate or the slots. */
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
  /* Invariant: Without it the form takes no files. */
  files?: WorkFormFiles;
  /* Invariant: Whether the person has a machine that can run their work. */
  machineReady?: (q: Q, member: Member) => Steps<boolean>;
  now?: () => number;
};

const MAX_FORM = 16 * 1024 * 1024 + MAX_BODY;
const readForm = createBodyReader({ slots: 4, maxBufferedBytes: 4 * MAX_FORM });

export async function handleWorkRequest(
  request: Request,
  options: WorkRequestOptions,
): Promise<Response | null> {
  const path = new URL(request.url).pathname;
  if (path === WORK_PROPOSALS_PATH) return handleProposalsRequest(request, options);
  if (path === WORK_TEMPLATES_PATH || path.startsWith(`${WORK_TEMPLATES_PATH}/`))
    return handleTemplatesRequest(request, options);
  if (isWorkSchedulesPath(path)) return handleSchedulesRequest(request, options);
  if (path !== WORK_API_PATH) return null;
  const { store, principal } = options;
  if (principal === undefined) return jsonResponse({ error: "Sign in to Paws." }, 401);
  if (request.method === "GET")
    return jsonResponse(
      await store.run((q) => workFormOptionsSteps(q, principal, options.machineReady)),
    );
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

function immediateKey(clientToken: string): string {
  return `form-files:${clientToken}`;
}

/* Invariant: Internal key prefixes that are never a legacy raw client token. A raw fallback must not start a saved proposal, an MCP item or another keyed start whose key the caller happens to name. */
function internalStartKey(key: string): boolean {
  return (
    key.startsWith("form-files:") ||
    key.startsWith("proposal:") ||
    key.startsWith("schedule:") ||
    key.startsWith("mcp:") ||
    key.startsWith("session.start_fresh:")
  );
}

/* Why: The key of an immediate start, falling back to a legacy raw client token stored before the prefixed key existed, so a retry across deployment still starts the same item once. */
async function immediateKeyFor(store: Db, workspaceId: string, clientToken: string) {
  const key = immediateKey(clientToken);
  if (await store.run((q) => workStartForKeySteps(q, workspaceId, key))) return key;
  if (internalStartKey(clientToken)) return key;
  return store.run(function* (q) {
    const existing = yield* workStartForKeySteps(q, workspaceId, clientToken);
    if (!existing || (yield* filedIssueOriginsSteps(q, ITEM_DEPENDENCY, existing.itemId)).length)
      return key;
    return clientToken;
  });
}

function proposalKey(clientToken: string): string {
  return `proposal:${clientToken}`;
}

function csrfAllowed(request: Request, options: WorkRequestOptions): boolean {
  return options.session === undefined || validWorkspaceCsrf(request, options.session);
}

function deniedWrite(error = "A valid CSRF token is required."): Response {
  return jsonResponse({ error }, 403);
}

async function proposalView(store: Db, item: WorkItemRecord, start: WorkStartRecord) {
  const proposer = await store.run((q) =>
    workspaceMemberSteps(q, start.workspaceId, start.proposedBy),
  );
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
    proposedPriority:
      item.proposedPriority === "high" || item.proposedPriority === "low"
        ? item.proposedPriority
        : "normal",
    proposedBy: start.proposedBy,
    proposedAt: start.proposedAt,
    proposedByName: proposer?.name ?? null,
  };
}

type ProposalFields = Partial<
  Pick<
    SaveWorkInput,
    "title" | "brief" | "acceptanceCriteria" | "repository" | "mode" | "proposedPriority"
  >
>;

function proposalFields(raw: unknown): ProposalFields | string {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    return "Send the proposal fields as an object.";
  const value = raw as Record<string, unknown>;
  const fields: ProposalFields = {};
  for (const key of [
    "title",
    "brief",
    "acceptanceCriteria",
    "repository",
    "mode",
    "proposedPriority",
  ] as const) {
    if (!(key in value)) continue;
    const entry = value[key];
    if (entry !== null && typeof entry !== "string") return `The ${key} must be text.`;
    if (key === "mode") {
      if (!(TASK_MODES as readonly string[]).includes(entry as string))
        return `Paws has no ${entry} mode.`;
      fields.mode = entry as TaskMode;
    } else if (key === "proposedPriority") {
      if (entry === null) {
        fields.proposedPriority = null;
        continue;
      }
      const priority = entry.trim();
      if (!(PROPOSED_PRIORITIES as readonly string[]).includes(priority))
        return "Priority must be high, normal or low, or null for normal.";
      fields.proposedPriority = priority as ProposedPriority;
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
        const names = new Map(
          (yield* workspaceMemberNamesSteps(q, principal.workspaceId)).map(({ id, name }) => [
            id,
            name,
          ]),
        );
        const visible = [];
        for (const row of rows)
          if (yield* proposalVisibleSteps(q, row.itemId, sessionIds))
            visible.push({ ...row, proposedByName: names.get(row.proposedBy) ?? null });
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
    return jsonResponse(
      await proposalView(store, saved.item, saved.start),
      saved.created ? 201 : 200,
    );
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
    return revised.ok
      ? jsonResponse(await proposalView(store, revised.item, revised.start))
      : refused(revised);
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
      ? jsonResponse(
          await proposalView(store, started.item, started.start),
          started.started ? 201 : 200,
        )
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
  return jsonResponse(await proposalView(store, dismissed.item, dismissed.start));
}

function templateView(row: WorkTemplateRecord, connected: ReadonlySet<string>) {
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

function templateFields(raw: unknown): WorkTemplateFields | string {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    return "Send the template as JSON.";
  const value = raw as Record<string, unknown>;
  const text = (key: string) =>
    typeof value[key] === "string" ? (value[key] as string).trim() : null;
  const name = text("name");
  if (!name || name.length > MAX_NAME) return `Add a template name under ${MAX_NAME} characters.`;
  const title = text("title");
  if (!title || title.length > MAX_NAME) return `Add a title under ${MAX_NAME} characters.`;
  const brief = text("brief");
  if (!brief || brief.length > MAX_TEXT)
    return `Describe the work under ${MAX_TEXT.toLocaleString("en-US")} characters.`;
  const rawCriteria = value["acceptanceCriteria"] ?? value["criteria"] ?? null;
  if (rawCriteria !== null && typeof rawCriteria !== "string")
    return "The acceptance criteria must be text.";
  const acceptanceCriteria =
    typeof rawCriteria === "string" && rawCriteria.trim() ? rawCriteria.trim() : null;
  if ((acceptanceCriteria ?? "").length > MAX_TEXT)
    return `Keep the acceptance criteria under ${MAX_TEXT.toLocaleString("en-US")} characters.`;
  const rawRepository = value["repository"] ?? null;
  if (rawRepository !== null && typeof rawRepository !== "string")
    return "The repository must be text.";
  const repository = typeof rawRepository === "string" ? rawRepository.trim() || null : null;
  if (value["mode"] !== undefined && value["mode"] !== null && typeof value["mode"] !== "string")
    return "The mode must be text.";
  const mode = text("mode") ?? "code";
  if (!(TASK_MODES as readonly string[]).includes(mode)) return `Paws has no ${mode} mode.`;
  return { name, title, brief, acceptanceCriteria, repository, mode: mode as TaskMode };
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
  const actor = { workspaceId: principal.workspaceId, userId: principal.userId };
  const body =
    method === "POST" || method === "PUT"
      ? await readBoundedJson(request, MAX_BODY).catch(() => null)
      : null;
  return store.transaction(function* (q) {
    yield* lockWorkTemplateMemberSteps(q, actor.workspaceId, actor.userId);
    const allowed = yield* startAllowedSteps(q, principal);
    if (allowed !== null)
      return templateId !== null
        ? jsonResponse({ error: TEMPLATE_NOT_FOUND }, 404)
        : deniedWrite(allowed);
    if (method === "GET") {
      const connected = new Set(
        [
          ...(yield* connectedRepositoriesSteps(q, actor.workspaceId)),
          ...(yield* listLocalRepositoriesSteps(q, actor.workspaceId)).map(({ id }) => id),
        ].map((name) => name.toLowerCase()),
      );
      const rows = yield* workTemplatesForUserSteps(q, actor.workspaceId, actor.userId);
      return jsonResponse({ templates: rows.map((row) => templateView(row, connected)) });
    }
    if (method === "DELETE") {
      const removed = yield* deleteWorkTemplateSteps(q, { ...actor, id: templateId! });
      return removed
        ? jsonResponse({ ok: true })
        : jsonResponse({ error: TEMPLATE_NOT_FOUND }, 404);
    }
    if (
      templateId !== null &&
      !(yield* workTemplateExistsSteps(q, actor.workspaceId, actor.userId, templateId))
    )
      return jsonResponse({ error: TEMPLATE_NOT_FOUND }, 404);
    const fields = templateFields(body);
    if (typeof fields === "string") return jsonResponse({ error: fields }, 400);
    let repository = fields.repository;
    if (repository !== null) {
      const binding = yield* connectedRepositorySteps(q, actor.workspaceId, repository);
      if (binding === null)
        return jsonResponse(
          { error: `${repository} is not a repository this workspace has connected.` },
          400,
        );
      repository = repositoryIdOf(binding);
    }
    const now = options.now?.() ?? Date.now();
    const input = { ...fields, repository, ...actor, now };
    const row =
      templateId === null
        ? yield* insertWorkTemplateSteps(q, { ...input, id: ulid(now) })
        : yield* updateWorkTemplateSteps(q, { ...input, id: templateId });
    if (row === null) return jsonResponse({ error: TEMPLATE_NOT_FOUND }, 404);
    const names = new Set(row.repository ? [row.repository.toLowerCase()] : []);
    return jsonResponse(templateView(row, names), templateId === null ? 201 : 200);
  });
}

async function handleSchedulesRequest(
  request: Request,
  options: WorkRequestOptions,
): Promise<Response | null> {
  const { store, principal } = options;
  if (principal === undefined) return jsonResponse({ error: "Sign in to Paws." }, 401);
  const path = new URL(request.url).pathname;
  const method = request.method;
  const collection = path === WORK_SCHEDULES_PATH;
  if (collection ? method !== "GET" && method !== "POST" : method !== "PATCH")
    return new Response(null, {
      status: 405,
      headers: { allow: collection ? "GET, POST" : "PATCH" },
    });
  const allowed = await store.run((q) => startAllowedSteps(q, principal));
  if (allowed !== null) return deniedWrite(allowed);
  if (method === "GET")
    return jsonResponse({
      schedules: (await listWorkSchedules(store, principal.workspaceId, principal.userId)).map(
        scheduleView,
      ),
    });
  if (!csrfAllowed(request, options)) return deniedWrite();
  const body = await readBoundedJson(request, MAX_BODY).catch(() => null);
  if (typeof body !== "object" || body === null || Array.isArray(body))
    return jsonResponse({ error: "Send the schedule as JSON." }, 400);
  const record = body as Record<string, unknown>;
  const actor = { workspaceId: principal.workspaceId, userId: principal.userId };
  const now = options.now?.();
  const timing = now === undefined ? {} : { now };
  if (collection) {
    const { itemId, version, frequency, localTime, timeZone } = record;
    if (
      ![itemId, frequency, localTime, timeZone].every((value) => typeof value === "string") ||
      typeof version !== "number"
    )
      return jsonResponse(
        { error: "Send itemId, version, frequency, localTime and timeZone." },
        400,
      );
    const result = await createWorkSchedule(store, {
      actor,
      itemId: itemId as string,
      version,
      frequency: frequency as string,
      localTime: localTime as string,
      timeZone: timeZone as string,
      sessionIds: options.sessionIds ?? [],
      ...timing,
    });
    return result.ok
      ? jsonResponse(scheduleView(result.schedule), 201)
      : jsonResponse({ error: result.refusal.message }, refusalStatus(result.refusal));
  }
  const id = path.slice(WORK_SCHEDULES_PATH.length + 1);
  if (!id || id.includes("/")) return jsonResponse({ error: "Paws has no such schedule." }, 404);
  const action = record["action"];
  if (action !== "pause" && action !== "resume" && action !== "end")
    return jsonResponse({ error: "Choose pause, resume or end." }, 400);
  const result = await updateWorkSchedule(store, { actor, id, action, ...timing });
  return result.ok
    ? jsonResponse(scheduleView(result.schedule))
    : jsonResponse({ error: result.refusal.message }, refusalStatus(result.refusal));
}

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

/* Why: Observers may follow work but not start it. The stored role allows `observer` while the typed role names only admin and member, so the check reads the stored text. */
const isObserver = (role: string): boolean => role === "observer";

function* startAllowedSteps(q: Q, principal: WorkspacePrincipal): Steps<string | null> {
  if (isObserver(principal.role)) return OBSERVER;
  const member = yield* workspaceMemberSteps(q, principal.workspaceId, principal.userId);
  if (member === null) return "Only members of this Paws workspace can start work.";
  if (isObserver(member.role)) return OBSERVER;
  const eligibility = canAct({ id: member.linearUserId ?? member.userId, member }, "delegate");
  return eligibility.allowed ? null : eligibility.reason;
}

function* workFormOptionsSteps(
  q: Q,
  principal: WorkspacePrincipal,
  machineReady: WorkRequestOptions["machineReady"],
): Steps<WorkFormOptions> {
  const reason = yield* startAllowedSteps(q, principal);
  if (reason !== null) return { canStart: false, reason, repositories: [], modes: TASK_MODES };
  const repositories = yield* connectedRepositoriesSteps(q, principal.workspaceId);
  const offered = { canStart: true, reason: null, repositories };
  if ((yield* storedWorkspaceModeSteps(q)) !== "local") return { ...offered, modes: TASK_MODES };
  const { workspaceId, userId } = principal;
  const codeRefusal = yield* codeWorkRefusalSteps(q, workspaceId);
  const facts = yield* viewerSetupFactsSteps(q, workspaceId, userId, true);
  const missing: WorkRunNeed[] = facts.agent ? [] : ["agent"];
  if (machineReady && !(yield* machineReady(q, { workspaceId, userId }))) missing.push("machine");
  return {
    ...offered,
    modes: codeRefusal === null ? TASK_MODES : TASK_MODES.filter((mode) => mode !== "code"),
    local: {
      codeRefusal,
      missing,
      empty: !facts.delegated,
      folders: (yield* listLocalRepositoriesSteps(q, workspaceId)).map(({ id, name, branch }) => ({
        id,
        name,
        branch,
      })),
    },
  };
}

type WorkInput = {
  idempotencyKey: string;
  title: string;
  brief: string;
  acceptanceCriteria: string | null;
  repository: string | null;
  mode: TaskMode;
  proposedPriority: ProposedPriority | null;
};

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
  const proposedPriority = text("proposedPriority");
  if (!clientToken) return "Reload the dashboard and try again.";
  if (title === undefined || brief === undefined || acceptanceCriteria === undefined)
    return "Title, brief and acceptance criteria must be text.";
  if (repository === undefined || mode === undefined || proposedPriority === undefined)
    return "Choose a repository, a mode and a priority.";
  if ((brief ?? "").length > MAX_TEXT)
    return `Keep the brief under ${MAX_TEXT.toLocaleString("en-US")} characters.`;
  if ((acceptanceCriteria ?? "").length > MAX_TEXT)
    return `Keep the acceptance criteria under ${MAX_TEXT.toLocaleString("en-US")} characters.`;
  if (!(TASK_MODES as readonly string[]).includes(mode)) return `Paws has no ${mode} mode.`;
  if (
    proposedPriority !== null &&
    !(PROPOSED_PRIORITIES as readonly string[]).includes(proposedPriority)
  )
    return "Priority must be high, normal or low, or null for normal.";
  return {
    idempotencyKey: clientToken,
    title: title ?? "",
    brief: brief ?? "",
    acceptanceCriteria: acceptanceCriteria?.trim() ? acceptanceCriteria : null,
    repository: repository?.trim() ? repository.trim() : null,
    mode: mode as TaskMode,
    proposedPriority: proposedPriority as ProposedPriority | null,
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

import { projectRoutesRequest, type ProjectDiscovery } from "./project-routes";
import type { z } from "zod";
import { ContractBodyError, readBody, send } from "../http-contract";
import { workContracts as routes } from "./http-contracts";
import { waitingFlowSteps } from "../issue-flows";
import { isAt, PROPOSED_PRIORITIES, ulid, type ProposedPriority, repositoryIdOf } from "../core";
import {
  auditWorkspaceAccessSteps,
  connectedRepositoriesSteps,
  connectedRepositorySteps,
  deleteWorkTemplateSteps,
  FORM_KEY,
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
  workTemplateExistsSteps,
  workTemplatesForUserSteps,
  type Db,
  type Q,
  type Steps,
  type WorkItemRecord,
  type WorkStartRecord,
  type WorkTemplateRecord,
  type WorkspaceSession,
} from "../db";
import { setWorkRelationsSteps, type WorkRelationsRefusal } from "../intake";
import { journalCaught } from "../journal";
import { createBodyReader } from "../webhook-body";
import { canAct, validWorkspaceCsrf, type WorkspacePrincipal } from "../workspace";
import {
  approveWork,
  missingRepositorySteps,
  dismissWork,
  reviseWork,
  saveAndStartWork,
  saveWork,
  startWork,
  type SaveAndStartResult,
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
import { newIssueWaitSteps, waitNotice, type WaitNotice } from "./waits";

/* Why: `GET /api/work`: whether the signed-in person may start work, and the repositories the New work form offers. `POST /api/work`: save and start one work item from the form, sent as JSON, or as a multipart form with the fields as JSON in `work` and the attached files in `file`. A form with files answers 429 as `POST /api/work/files` does: with `retry-after` in seconds and `{ error: "Too many uploads. Try again later." }` when its files would take the member past 120 in an hour, and with `retry-after: 5` and `{ error: "Too many uploads at once. Try again in a few seconds." }` while 4 uploads are being read. Neither saves or starts work. `/api/work/proposals` lists, saves, revises, starts and dismisses saved proposals. `/api/work/templates` lists and saves the caller's brief templates and `/api/work/templates/:id` updates and removes them. */
export const PROJECT_ROUTES_PATH = routes.projects.path;
export const WORK_API_PATH = "/api/work";
export const WORK_PROPOSALS_PATH = "/api/work/proposals";
export const WORK_TEMPLATES_PATH = "/api/work/templates";

const WORK_TEMPLATE_ROUTE = /^\/api\/work\/templates\/([a-z0-9_-]+)$/i;
const TEMPLATE_NOT_FOUND = "Paws has no such template in this workspace.";
export const WORK_SCHEDULES_PATH = "/api/work/schedules";

export function isWorkSchedulesPath(path: string): boolean {
  return path === WORK_SCHEDULES_PATH || path.startsWith(`${WORK_SCHEDULES_PATH}/`);
}

/* Invariant: What the New work form needs before it is shown. */
export type WorkFormOptions = {
  canStart: boolean;
  reason: string | null;
  repositories: string[];
  /* Invariant: Only on a local Paws. `refusal` says why no work can start yet, `missing` what the work still needs to run, and `empty` whether nothing was ever saved or started. */
  local?: {
    refusal: string | null;
    missing: readonly WorkRunNeed[];
    empty: boolean;
    /* Security: Without the path, which only Paws itself needs. */
    folders: readonly { id: string; name: string; branch: string }[];
  };
};

export type WorkRunNeed = "agent" | "machine";

export type StartedWork = {
  itemId: string;
  key: string;
  created: boolean;
  admission?: "queued" | "accepted";
  /* Invariant: There when the agent waits for something first. */
  waits?: WaitNotice;
};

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
  discoverProjects?: ProjectDiscovery;
  store: Db;
  principal: WorkspacePrincipal | undefined;
  session?: WorkspaceSession;
  sessionIds?: readonly string[];
  /* Invariant: Without it the form takes no files. */
  files?: WorkFormFiles;
  /* Invariant: Whether the person has a machine that can run their work. */
  machineReady?: (q: Q, member: Member) => Steps<boolean>;
  /* Invariant: The word of a person on an issue that Paws may have made and can't find. Gives what stands in the way, or null. */
  lostIssue?: (work: { itemId: string; issue: string | null }) => Promise<string | null>;
  now?: () => number;
};

const MAX_FORM = 16 * 1024 * 1024 + MAX_BODY;
const readForm = createBodyReader({ slots: 4, maxBufferedBytes: 4 * MAX_FORM });

export async function handleWorkRequest(
  request: Request,
  options: WorkRequestOptions,
): Promise<Response | null> {
  const path = new URL(request.url).pathname;
  if (path === PROJECT_ROUTES_PATH)
    return projectRoutesRequest(request, options, csrfAllowed(request, options));
  if (path === WORK_PROPOSALS_PATH) return handleProposalsRequest(request, options);
  if (path === WORK_TEMPLATES_PATH || path.startsWith(`${WORK_TEMPLATES_PATH}/`))
    return handleTemplatesRequest(request, options);
  if (isWorkSchedulesPath(path)) return handleSchedulesRequest(request, options);
  if (path !== WORK_API_PATH) return null;
  const { store, principal } = options;
  const contract = request.method === "GET" ? routes.form : routes.start;
  if (principal === undefined) return send(contract, 401, { error: "Sign in to Paws." });
  if (request.method === "GET")
    return send(
      contract,
      200,
      await store.run((q) => workFormOptionsSteps(q, principal, options.machineReady)),
    );
  if (request.method !== "POST")
    return new Response(null, { status: 405, headers: { allow: "GET, POST" } });
  if (!csrfAllowed(request, options))
    return send(contract, 403, { error: "A valid CSRF token is required." });
  const allowed = await store.run((q) => startAllowedSteps(q, principal));
  if (allowed !== null) return send(contract, 403, { error: allowed });
  const multipart = /^multipart\/form-data\b/i.test(request.headers.get("content-type") ?? "");
  if (multipart) return startWithFiles(request, options, principal);
  const input = await readBody(routes.start, request, MAX_BODY).then(workInput, (error) =>
    error instanceof ContractBodyError && error.issues[0]
      ? error.issues[0].message
      : "Send the New work form as JSON.",
  );
  if (typeof input === "string") return send(contract, 400, { error: input });
  const result = await saveAndStartWork(store, {
    actor: { workspaceId: principal.workspaceId, userId: principal.userId },
    ...input,
    idempotencyKey: immediateKey(input.idempotencyKey),
    ...(options.now ? { now: options.now() } : {}),
  });
  return startedResponse(result);
}

function immediateKey(clientToken: string): string {
  return FORM_KEY + clientToken;
}

function proposalKey(clientToken: string): string {
  return `proposal:${clientToken}`;
}

function csrfAllowed(request: Request, options: WorkRequestOptions): boolean {
  return options.session === undefined || validWorkspaceCsrf(request, options.session);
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
    proposedPriority:
      item.proposedPriority === "high" || item.proposedPriority === "low"
        ? item.proposedPriority
        : "normal",
    proposedBy: start.proposedBy,
    proposedAt: start.proposedAt,
    proposedByName: proposer?.name ?? null,
    ...(await store.run((q) => waitingFlowSteps(q, item.id))),
    ...(await store.run((q) => newIssueWaitSteps(q, item.id))),
  };
}

type ProposalFields = Partial<
  Pick<SaveWorkInput, "title" | "brief" | "acceptanceCriteria" | "repository" | "proposedPriority">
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
    "proposedPriority",
  ] as const) {
    if (!(key in value)) continue;
    const entry = value[key];
    if (entry !== null && typeof entry !== "string") return `The ${key} must be text.`;
    if (key === "proposedPriority") {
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
  const method = request.method;
  const contract = method === "GET" ? routes.proposals : routes.propose;
  if (principal === undefined) return send(contract, 401, { error: "Sign in to Paws." });
  if (method !== "GET" && method !== "POST")
    return new Response(null, { status: 405, headers: { allow: "GET, POST" } });
  if (method === "POST" && !csrfAllowed(request, options))
    return send(contract, 403, { error: "A valid CSRF token is required." });
  const allowed = await store.run((q) => startAllowedSteps(q, principal));
  if (allowed !== null) return send(contract, 403, { error: allowed });
  const sessionIds = options.sessionIds ?? [];
  if (method === "GET")
    return send(contract, 200, {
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
            visible.push({
              ...row,
              proposedByName: names.get(row.proposedBy) ?? null,
              ...(yield* waitingFlowSteps(q, row.itemId)),
              ...(yield* newIssueWaitSteps(q, row.itemId)),
            });
        return visible;
      }),
    });
  const record = await readBody(routes.propose, request, MAX_BODY).catch((error) =>
    error instanceof ContractBodyError && error.issues[0]?.path.length
      ? error.issues[0].message
      : "Send the proposal as JSON.",
  );
  if (typeof record === "string") return send(contract, 400, { error: record });
  const action = record.action;
  const itemId = record.itemId;
  const actor = { workspaceId: principal.workspaceId, userId: principal.userId };
  const now = options.now?.();
  const nowField = now !== undefined ? { now } : {};
  if (itemId === undefined) {
    if (action !== undefined) return send(contract, 400, { error: "Send the proposal to change." });
    const input = parseWorkInput(record);
    if (typeof input === "string") return send(contract, 400, { error: input });
    const saved = await saveWork(store, {
      actor,
      ...input,
      idempotencyKey: proposalKey(input.idempotencyKey),
      needsApproval: true,
      ...nowField,
    });
    if (!saved.ok)
      return send(contract, refusalStatus(saved.refusal), { error: saved.refusal.message });
    if (
      !saved.created &&
      !(await store.run((q) => proposalVisibleSteps(q, saved.item.id, sessionIds)))
    )
      return send(contract, 404, { error: "Paws has no such work in this workspace." });
    return send(
      contract,
      saved.created ? 201 : 200,
      await proposalView(store, saved.item, saved.start),
    );
  }
  const version = record["version"];
  if (typeof version !== "number" || !Number.isInteger(version) || version < 0)
    return send(contract, 400, { error: "Send the version you saw." });
  if (action === undefined)
    return send(contract, 400, { error: "Choose revise, start or dismiss." });
  if (!(await store.run((q) => proposalVisibleSteps(q, itemId, sessionIds))))
    return send(contract, 404, { error: "Paws has no such work in this workspace." });
  const refused = (result: Extract<StartWorkResult, { ok: false }>) =>
    send(contract, refusalStatus(result.refusal), { error: result.refusal.message });
  if (action === "revise") {
    const fields = proposalFields(record["fields"] !== undefined ? record["fields"] : record);
    if (typeof fields === "string") return send(contract, 400, { error: fields });
    const revised = await reviseWork(store, {
      actor,
      itemId,
      expectedVersion: version,
      ...fields,
      ...nowField,
    });
    return revised.ok
      ? send(contract, 200, await proposalView(store, revised.item, revised.start))
      : refused(revised);
  }
  if (action === "start") {
    if (record.lostIssue !== undefined && options.lostIssue) {
      const problem = await options.lostIssue({ itemId, issue: record.lostIssue });
      if (problem !== null) return send(contract, 409, { error: problem });
    }
    const started = await startWork(store, {
      actor,
      itemId,
      expectedVersion: version,
      fromDashboardProposals: true,
      ...nowField,
    });
    return started.ok
      ? send(
          contract,
          started.started ? 201 : 200,
          await proposalView(store, started.item, started.start),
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
  return send(contract, 200, await proposalView(store, dismissed.item, dismissed.start));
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
  const method = request.method;
  const contract = collection
    ? method === "GET"
      ? routes.templates
      : routes.createTemplate
    : method === "DELETE"
      ? routes.removeTemplate
      : routes.updateTemplate;
  if (principal === undefined) return send(contract, 401, { error: "Sign in to Paws." });
  if (!collection && match === null) return send(contract, 404, { error: TEMPLATE_NOT_FOUND });
  const templateId = match ? decodeURIComponent(match[1]!) : null;
  const methods = collection ? "GET, POST" : "PUT, DELETE";
  if (collection ? method !== "GET" && method !== "POST" : method !== "PUT" && method !== "DELETE")
    return new Response(null, { status: 405, headers: { allow: methods } });
  if (method !== "GET" && !csrfAllowed(request, options))
    return send(contract, 403, { error: "A valid CSRF token is required." });
  const actor = { workspaceId: principal.workspaceId, userId: principal.userId };
  const fields =
    "request" in contract
      ? await readBody(contract, request, MAX_BODY).catch((error) =>
          error instanceof ContractBodyError && error.issues[0]
            ? error.issues[0].message
            : "Send the template as JSON.",
        )
      : "Send the template as JSON.";
  return store.transaction(function* (q) {
    yield* lockWorkTemplateMemberSteps(q, actor.workspaceId, actor.userId);
    const allowed = yield* startAllowedSteps(q, principal);
    if (allowed !== null)
      return templateId !== null
        ? send(contract, 404, { error: TEMPLATE_NOT_FOUND })
        : send(contract, 403, { error: allowed });
    if (method === "GET") {
      const connected = new Set(
        [
          ...(yield* connectedRepositoriesSteps(q, actor.workspaceId)),
          ...(yield* listLocalRepositoriesSteps(q, actor.workspaceId)).map(({ id }) => id),
        ].map((name) => name.toLowerCase()),
      );
      const rows = yield* workTemplatesForUserSteps(q, actor.workspaceId, actor.userId);
      return send(contract, 200, { templates: rows.map((row) => templateView(row, connected)) });
    }
    if (method === "DELETE") {
      const removed = yield* deleteWorkTemplateSteps(q, { ...actor, id: templateId! });
      return removed
        ? send(contract, 200, { ok: true })
        : send(contract, 404, { error: TEMPLATE_NOT_FOUND });
    }
    if (
      templateId !== null &&
      !(yield* workTemplateExistsSteps(q, actor.workspaceId, actor.userId, templateId))
    )
      return send(contract, 404, { error: TEMPLATE_NOT_FOUND });
    if (typeof fields === "string") return send(contract, 400, { error: fields });
    let repository = fields.repository;
    if (repository !== null) {
      const binding = yield* connectedRepositorySteps(q, actor.workspaceId, repository);
      if (binding === null)
        return send(contract, 400, {
          error: `${repository} is not a repository this workspace has connected.`,
        });
      repository = repositoryIdOf(binding);
    }
    const now = options.now?.() ?? Date.now();
    const input = { ...fields, repository, ...actor, now };
    const row =
      templateId === null
        ? yield* insertWorkTemplateSteps(q, { ...input, id: ulid(now) })
        : yield* updateWorkTemplateSteps(q, { ...input, id: templateId });
    if (row === null) return send(contract, 404, { error: TEMPLATE_NOT_FOUND });
    const names = new Set(row.repository ? [row.repository.toLowerCase()] : []);
    return send(contract, templateId === null ? 201 : 200, templateView(row, names));
  });
}

async function handleSchedulesRequest(
  request: Request,
  options: WorkRequestOptions,
): Promise<Response | null> {
  const { store, principal } = options;
  const path = new URL(request.url).pathname;
  const method = request.method;
  const collection = path === WORK_SCHEDULES_PATH;
  const contract = !collection
    ? routes.updateSchedule
    : method === "GET"
      ? routes.schedules
      : routes.createSchedule;
  if (principal === undefined) return send(contract, 401, { error: "Sign in to Paws." });
  if (collection ? method !== "GET" && method !== "POST" : method !== "PATCH")
    return new Response(null, {
      status: 405,
      headers: { allow: collection ? "GET, POST" : "PATCH" },
    });
  const allowed = await store.run((q) => startAllowedSteps(q, principal));
  if (allowed !== null) return send(contract, 403, { error: allowed });
  if (method === "GET")
    return send(contract, 200, {
      schedules: (await listWorkSchedules(store, principal.workspaceId, principal.userId)).map(
        scheduleView,
      ),
    });
  if (!csrfAllowed(request, options))
    return send(contract, 403, { error: "A valid CSRF token is required." });
  const actor = { workspaceId: principal.workspaceId, userId: principal.userId };
  const now = options.now?.();
  const timing = now === undefined ? {} : { now };
  if (collection) {
    const input = await readBody(routes.createSchedule, request, MAX_BODY).catch((error) =>
      error instanceof ContractBodyError && error.issues[0]?.path.length
        ? "Send itemId, version, frequency, localTime and timeZone."
        : "Send the schedule as JSON.",
    );
    if (typeof input === "string") return send(contract, 400, { error: input });
    const result = await createWorkSchedule(store, {
      actor,
      ...input,
      sessionIds: options.sessionIds ?? [],
      ...timing,
    });
    return result.ok
      ? send(contract, 201, scheduleView(result.schedule))
      : send(contract, refusalStatus(result.refusal), { error: result.refusal.message });
  }
  const body = await readBody(routes.updateSchedule, request, MAX_BODY).catch((error) =>
    error instanceof ContractBodyError && error.issues[0]?.path.length ? "invalid" : null,
  );
  if (body === null) return send(contract, 400, { error: "Send the schedule as JSON." });
  const id = path.slice(WORK_SCHEDULES_PATH.length + 1);
  if (!id || id.includes("/")) return send(contract, 404, { error: "Paws has no such schedule." });
  if (typeof body === "string")
    return send(contract, 400, { error: "Choose pause, resume or end." });
  const result = await updateWorkSchedule(store, { actor, id, action: body.action, ...timing });
  return result.ok
    ? send(contract, 200, scheduleView(result.schedule))
    : send(contract, refusalStatus(result.refusal), { error: result.refusal.message });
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
  const response = send(routes.start, 429, { error });
  response.headers.set("retry-after", String(retryAfterSeconds));
  return response;
}

async function startFromForm(
  request: Request,
  options: WorkRequestOptions,
  principal: WorkspacePrincipal,
): Promise<Response> {
  const body = await readForm(request, MAX_FORM, 60_000);
  if (body instanceof Response)
    return send(routes.start, body.status, {
      error:
        body.status === 413
          ? "The files are too large to send at once."
          : "Send the New work form again.",
    });
  let form: Form;
  try {
    form = await new Response(body, {
      headers: { "content-type": request.headers.get("content-type") ?? "" },
    }).formData();
  } catch (error) {
    journalCaught(error, "work-start.http.startWithFiles", null);
    return send(routes.start, 400, { error: "Send the New work form again." });
  }
  const work = form.get("work");
  let fields: unknown = null;
  try {
    fields = typeof work === "string" && work.length <= MAX_BODY ? JSON.parse(work) : null;
  } catch (error) {
    journalCaught(error, "work-start.http.startWithFiles.json", null);
  }
  const input = parseWorkInput(fields);
  if (typeof input === "string") return send(routes.start, 400, { error: input });
  if (!options.files && form.getAll("file").length > 0)
    return send(routes.start, 503, { error: "This Paws has no place to keep files." });
  const files = options.files ? await options.files.check(form, principal) : null;
  if (files && !files.ok)
    return files.retryAfterSeconds === undefined
      ? send(routes.start, 400, { error: files.error })
      : tooManyUploads(files.error, files.retryAfterSeconds);
  const actor = { workspaceId: principal.workspaceId, userId: principal.userId };
  const now = options.now?.();
  const saved = await saveWork(options.store, {
    actor,
    ...input,
    idempotencyKey: immediateKey(input.idempotencyKey),
    needsApproval: true,
    ...(now !== undefined ? { now } : {}),
  });
  if (!saved.ok)
    return send(routes.start, refusalStatus(saved.refusal), { error: saved.refusal.message });
  if (files && saved.start.startedAt === null) {
    const kept = await files.keep(saved.item.id, principal.userId, now);
    if (kept !== null) return send(routes.start, 400, { error: kept });
  }
  const { version, approvedVersion, startedAt } = saved.start;
  const timing = now !== undefined ? { now } : {};
  // Security: The person who sends the form approves it, and only once all of its files are there.
  if (startedAt === null && approvedVersion === null)
    await approveWork(options.store, { actor, itemId: saved.item.id, version, ...timing });
  const result = await startWork(options.store, {
    ...{ actor, itemId: saved.item.id, expectedVersion: version, ...timing },
  });
  return startedResponse(result.ok ? result : { ...result, saved });
}

function startedResponse(result: SaveAndStartResult): Response {
  if (!result.ok)
    return send(routes.start, refusalStatus(result.refusal), {
      error: result.refusal.message,
      ...(result.saved && isAt(result.saved.item, "start") && { saved: result.saved.item.key }),
    });
  const started: StartedWork = {
    itemId: result.item.id,
    key: result.item.key,
    created: result.started,
    admission: isAt(result.item, "slot") ? "queued" : "accepted",
    ...(result.waits && { waits: waitNotice(result.waits) }),
  };
  return send(routes.start, result.started ? 201 : 200, started);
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
  if (reason !== null) return { canStart: false, reason, repositories: [] };
  const repositories = yield* connectedRepositoriesSteps(q, principal.workspaceId);
  const offered = { canStart: true, reason: null, repositories };
  if ((yield* storedWorkspaceModeSteps(q)) !== "local") return offered;
  const { workspaceId, userId } = principal;
  const refusal = yield* missingRepositorySteps(q, workspaceId);
  const facts = yield* viewerSetupFactsSteps(q, workspaceId, userId, true);
  const missing: WorkRunNeed[] = facts.agent ? [] : ["agent"];
  if (machineReady && !(yield* machineReady(q, { workspaceId, userId }))) missing.push("machine");
  return {
    ...offered,
    local: {
      refusal,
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
  proposedPriority: ProposedPriority | null;
};

function parseWorkInput(body: unknown): WorkInput | string {
  const result = routes.start.request.safeParse(body);
  return result.success ? workInput(result.data) : result.error.issues[0]!.message;
}

function workInput({
  clientToken,
  title,
  brief,
  acceptanceCriteria,
  repository,
  proposedPriority = null,
}: z.infer<typeof routes.start.request>): WorkInput | string {
  if ((brief ?? "").length > MAX_TEXT)
    return `Keep the brief under ${MAX_TEXT.toLocaleString("en-US")} characters.`;
  if ((acceptanceCriteria ?? "").length > MAX_TEXT)
    return `Keep the acceptance criteria under ${MAX_TEXT.toLocaleString("en-US")} characters.`;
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
    if (!access) return send(routes.relations, 401, { error: "Sign in to Paws." });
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
      return send(routes.relations, 403, { error: "A valid CSRF token is required." });
    }
    const raw = await readBody(routes.relations, request, 16 * 1024).catch((error) =>
      error instanceof ContractBodyError && error.issues[0]?.path.length
        ? "Send key, version, blockers and parentKey."
        : "Send the relationships as JSON.",
    );
    if (typeof raw === "string") return send(routes.relations, 400, { error: raw });
    const { key, version, dependsOn, parentKey } = raw;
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
      return send(routes.relations, status, { error, reason: result.reason });
    }
    return send(routes.relations, 200, result);
  };
}

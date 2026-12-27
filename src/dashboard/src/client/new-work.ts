import { workspaceReader } from "./workspace-identity";
import { PROPOSED_PRIORITIES, type ProposedPriority } from "../../../core";
import { clearAllTextDrafts, readTextDraft, writeTextDraft, type DraftTarget } from "./draft-store";
import { journalCaught } from "../journal";
import { renderMarkup } from "./theme";
import { FOLDER_PICKER_BUTTON, renderFolderPicker } from "./folder-picker";
import { esc } from "./format";
import { readCsrfToken } from "./csrf";
import {
  addLocalFolder,
  listFolders,
  parseLocalFolders,
  removeLocalFolder,
  renderLocalFolders,
  repositoryLabel,
  type LocalFolder,
} from "./local-folders";
import { routeHref } from "./route";
import { settingsRow } from "./ui/design-markup";
import { fileSize } from "./work-files";
import { NEW_WORK_PANEL, renderWorkPanel } from "./work-panel";
import { closeWorkPanel, focusOnOpen, offerWorkPanel, showPanelError } from "./work-panel-control";

export const NEW_WORK_API_PATH = "/api/work";
export const NEW_WORK_PROPOSALS_PATH = "/api/work/proposals";
export const NEW_WORK_TEMPLATES_PATH = "/api/work/templates";
const SCHEDULES_PATH = "/api/work/schedules";

type Schedule = {
  id: string;
  title: string;
  frequency: string;
  localTime: string;
  timeZone: string;
  state: string;
  nextOccurrence: number | null;
  failureReason: string | null;
};

export type NewWorkOptions = {
  repositories: string[];
  modes: string[];
  proposals?: ProposedWork[];
  templates?: WorkTemplate[];
  schedules?: Schedule[];
  /* Invariant: Only a local Paws sends this. */
  local?: LocalWork;
};

type LocalWork = {
  codeRefusal: string | null;
  missing: string[];
  empty: boolean;
  folders: LocalFolder[];
};

export type NewWorkFields = {
  title: string;
  brief: string;
  acceptanceCriteria: string;
  repository: string;
  mode: string;
  proposedPriority?: ProposedPriority;
  /* Invariant: Files to attach to the work. They are sent with the form and kept before it starts. */
  files?: readonly File[];
};

export type ProposedWork = {
  itemId: string;
  key: string;
  version: number;
  title: string;
  brief: string;
  acceptanceCriteria: string | null;
  repository: string | null;
  mode: string;
  proposedPriority?: ProposedPriority;
  proposedAt?: number;
  proposedBy?: string;
  proposedByName?: string | null;
};

export type WorkTemplate = {
  id: string;
  name: string;
  title: string;
  brief: string;
  acceptanceCriteria: string | null;
  repository: string | null;
  mode: string;
};

const MODE_LABELS: Record<string, string> = {
  code: "Change code and open a pull request",
  answer: "Answer a question",
  artifact: "Make a file",
  plan: "Write a plan",
};

// Why: Only work on a connected repository opens a pull request. Work on a folder doesn't.
const modeLabel = (mode: string, folder: boolean): string =>
  mode === "code" && folder ? "Change code" : (MODE_LABELS[mode] ?? mode);

const onFolder = (repository: string | null, folders?: readonly LocalFolder[]): boolean =>
  folders !== undefined &&
  (repository === null ? folders.length > 0 : repository.startsWith("local:"));

/* Why: An older issue names a folder the way people see it, so its name finds it too. */
function offeredRepository(options: NewWorkOptions, wanted: string | null): string {
  const key = wanted?.toLowerCase();
  if (!key) return "";
  return (
    options.repositories.find((entry) => entry.toLowerCase() === key) ??
    options.local?.folders.find(
      ({ id, name }) => id.toLowerCase() === key || name.toLowerCase() === key,
    )?.id ??
    ""
  );
}

const PRIORITY_LABELS: Record<ProposedPriority, string> = {
  high: "High",
  normal: "Normal",
  low: "Low",
};

const PRIORITY_RANK: Record<ProposedPriority, number> = { high: 0, normal: 1, low: 2 };

function priorityOf(value: unknown): ProposedPriority {
  return (PROPOSED_PRIORITIES as readonly string[]).includes(value as string)
    ? (value as ProposedPriority)
    : "normal";
}

function compareProposals(left: ProposedWork, right: ProposedWork): number {
  return (
    PRIORITY_RANK[priorityOf(left.proposedPriority)] -
      PRIORITY_RANK[priorityOf(right.proposedPriority)] ||
    (left.key < right.key ? -1 : left.key > right.key ? 1 : 0) ||
    left.itemId.localeCompare(right.itemId)
  );
}

type NewWorkDraft = Omit<NewWorkFields, "files">;

function newWorkDraftTarget(): DraftTarget {
  return { form: "new-work", targetId: "" };
}

function defaultNewWorkMode(options: NewWorkOptions): string {
  return options.modes.includes("code") ? "code" : (options.modes[0] ?? "code");
}

function isNewWorkDraftEmpty(draft: NewWorkDraft, options: NewWorkOptions): boolean {
  return (
    draft.title === "" &&
    draft.brief === "" &&
    draft.acceptanceCriteria === "" &&
    draft.repository === "" &&
    draft.mode === defaultNewWorkMode(options) &&
    priorityOf(draft.proposedPriority) === "normal"
  );
}

function readNewWorkDraft(options: NewWorkOptions): NewWorkDraft | null {
  const raw = readTextDraft(newWorkDraftTarget());
  if (!raw) return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
    const record = value as Record<string, unknown>;
    const text = (name: string) => (typeof record[name] === "string" ? record[name] : "");
    const repository = text("repository");
    const mode = text("mode");
    const draft: NewWorkDraft = {
      title: text("title"),
      brief: text("brief"),
      acceptanceCriteria: text("acceptanceCriteria"),
      repository: offeredRepository(options, repository),
      mode: options.modes.includes(mode) ? mode : defaultNewWorkMode(options),
      proposedPriority: priorityOf(record["proposedPriority"]),
    };
    return isNewWorkDraftEmpty(draft, options) ? null : draft;
  } catch {
    return null;
  }
}

function writeNewWorkDraft(draft: NewWorkDraft, options: NewWorkOptions): void {
  if (isNewWorkDraftEmpty(draft, options)) {
    writeTextDraft(newWorkDraftTarget(), null);
    return;
  }
  writeTextDraft(
    newWorkDraftTarget(),
    JSON.stringify({
      title: draft.title,
      brief: draft.brief,
      acceptanceCriteria: draft.acceptanceCriteria,
      repository: draft.repository,
      mode: draft.mode,
      proposedPriority: priorityOf(draft.proposedPriority),
    }),
  );
}

export function parseNewWorkOptions(body: unknown): NewWorkOptions | null {
  if (typeof body !== "object" || body === null) return null;
  const value = body as Record<string, unknown>;
  if (value["canStart"] !== true) return null;
  const strings = (entry: unknown): string[] =>
    Array.isArray(entry) ? entry.filter((item): item is string => typeof item === "string") : [];
  const modes = strings(value["modes"]);
  const local = value["local"];
  return {
    repositories: strings(value["repositories"]),
    modes: modes.length ? modes : ["code"],
    ...(record(local)
      ? {
          local: {
            codeRefusal: typeof local["codeRefusal"] === "string" ? local["codeRefusal"] : null,
            missing: strings(local["missing"]),
            empty: local["empty"] === true,
            folders: parseLocalFolders(local["folders"]),
          },
        }
      : {}),
  };
}

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function parsedProposal(value: unknown): ProposedWork | null {
  if (!record(value)) return null;
  const text = (name: string) => (typeof value[name] === "string" ? (value[name] as string) : null);
  const itemId = text("itemId");
  const key = text("key");
  const version = value["version"];
  if (itemId === null || key === null || typeof version !== "number") return null;
  return {
    itemId,
    key,
    version,
    title: text("title") ?? "",
    brief: text("brief") ?? "",
    acceptanceCriteria: text("acceptanceCriteria"),
    repository: text("repository"),
    mode: text("mode") ?? "code",
    proposedPriority: priorityOf(value["proposedPriority"] ?? value["priority"]),
    ...(typeof value.proposedBy === "string" ? { proposedBy: value.proposedBy } : {}),
    ...(typeof value.proposedAt === "number" ? { proposedAt: value.proposedAt } : {}),
    proposedByName: text("proposedByName"),
  };
}

export function parseProposals(body: unknown): ProposedWork[] {
  const list = Array.isArray(body) ? body : record(body) ? body["proposals"] : [];
  return Array.isArray(list)
    ? list
        .map(parsedProposal)
        .filter((proposal): proposal is ProposedWork => proposal !== null)
        .sort(compareProposals)
    : [];
}

function parsedTemplate(value: unknown): WorkTemplate | null {
  if (!record(value)) return null;
  const text = (name: string) => (typeof value[name] === "string" ? (value[name] as string) : null);
  const id = text("id");
  if (id === null) return null;
  return {
    id,
    name: text("name") ?? text("title") ?? "",
    title: text("title") ?? "",
    brief: text("brief") ?? "",
    acceptanceCriteria: text("acceptanceCriteria"),
    repository: text("repository"),
    mode: text("mode") ?? "code",
  };
}

export function parseTemplates(body: unknown): WorkTemplate[] {
  const list = Array.isArray(body) ? body : record(body) ? body["templates"] : [];
  return Array.isArray(list)
    ? list.map(parsedTemplate).filter((template): template is WorkTemplate => template !== null)
    : [];
}

export function renderTemplateList(
  templates: readonly WorkTemplate[],
  folders?: readonly LocalFolder[],
): string {
  const rows = templates.length
    ? `<ul role="list" class="flex min-w-0 flex-col gap-3">${templates.map((template) => `<li class="row" data-template-item="${esc(template.id)}"><div class="flex min-w-0 flex-col gap-1"><div class="flex min-w-0 flex-wrap items-center gap-2"><strong>${esc(template.name)}</strong><span class="muted">${esc(template.title)}</span></div><p class="muted">${esc(repositoryLabel(template.repository, folders))} · ${esc(modeLabel(template.mode, onFolder(template.repository, folders)))}</p></div><div class="row wrap"><button type="button" class="btn sm" data-template-action="reuse">Reuse</button><button type="button" class="btn sm" data-template-action="edit">Edit</button><button type="button" class="btn sm" data-template-action="remove">Remove</button></div></li>`).join("")}</ul>`
    : `<p class="muted" data-templates-empty>No templates yet. Save this brief as a template to reuse it later.</p>`;
  return `<section data-templates aria-label="Task templates"><h3>Templates</h3>${rows}</section>`;
}

export function renderProposalList(
  proposals: readonly ProposedWork[],
  folders?: readonly LocalFolder[],
): string {
  const item = (proposal: ProposedWork) => {
    const priority = priorityOf(proposal.proposedPriority);
    const proposer =
      typeof proposal.proposedByName === "string" && proposal.proposedByName.length > 0
        ? `<p class="muted" data-proposal-proposer>Proposed by ${esc(proposal.proposedByName)}</p>`
        : "";
    return `<li class="row" data-proposal-item="${esc(proposal.itemId)}"><div class="flex min-w-0 flex-col gap-1"><div class="flex min-w-0 flex-wrap items-center gap-2"><strong>${esc(proposal.title)}</strong><span class="mono muted">${esc(proposal.key)}</span><span class="muted" data-proposal-priority>${esc(PRIORITY_LABELS[priority])}</span></div><p class="muted">${esc(repositoryLabel(proposal.repository, folders))} · ${esc(modeLabel(proposal.mode, onFolder(proposal.repository, folders)))}</p>${proposer}</div><div class="row wrap"><button type="button" class="btn sm primary" data-proposal-action="start">Start</button><button type="button" class="btn sm" data-proposal-action="edit">Edit</button><button type="button" class="btn sm" data-proposal-action="dismiss">Dismiss</button></div></li>`;
  };
  const ordered = [...proposals].sort(compareProposals);
  const rows = ordered.length
    ? `<ul role="list" class="flex min-w-0 flex-col gap-3">${ordered.map(item).join("")}</ul>`
    : `<p class="muted" data-proposals-empty>No saved proposals yet. Save one for later to keep it here.</p>`;
  return `<section data-proposals aria-label="Saved proposals"><h3>Saved proposals</h3>${rows}</section>`;
}

function renderSchedules(
  proposals: readonly ProposedWork[],
  schedules: readonly Schedule[],
): string {
  const choices = proposals
    .map((p) => `<option value="${esc(p.itemId)}">${esc(p.title)}</option>`)
    .join("");
  const rows = schedules
    .map((s) => {
      const next =
        s.nextOccurrence === null
          ? "Not scheduled"
          : new Date(s.nextOccurrence).toLocaleString("en-US", { timeZone: s.timeZone });
      const buttons =
        s.state === "ended"
          ? ""
          : `<button class="btn sm" type="button" data-schedule-action="${s.state === "active" ? "pause" : "resume"}">${s.state === "active" ? "Pause" : "Resume"}</button><button class="btn sm" type="button" data-schedule-action="end">End</button>`;
      return `<li class="row" data-schedule-id="${esc(s.id)}"><div><strong>${esc(s.title)}</strong><p class="muted">${esc(s.state)} · ${esc(s.frequency)} at ${esc(s.localTime)} (${esc(s.timeZone)})</p><p>Next occurrence: ${esc(next)}</p>${s.failureReason ? `<p role="alert">${esc(s.failureReason)}</p>` : ""}</div><div class="row wrap">${buttons}</div></li>`;
    })
    .join("");
  return `<section class="mt-4 flex flex-col gap-3" aria-label="Recurring proposals"><h3>Recurring proposals</h3><p class="muted">Save a new proposal each time. A person still has to start it.</p>${rows ? `<ul role="list" class="flex flex-col gap-3">${rows}</ul>` : '<p class="muted">No recurring proposals yet.</p>'}${choices ? `<div class="grid gap-2"><label class="grid gap-1">Saved proposal <select data-schedule-source>${choices}</select></label><label class="grid gap-1">Repeat <select data-schedule-frequency><option value="daily">Daily</option><option value="weekly">Weekly on today's local weekday</option></select></label><label class="grid gap-1">Local time <input type="time" value="09:00" data-schedule-time></label><label class="grid gap-1">Time zone <input data-schedule-zone value="${esc(Intl.DateTimeFormat().resolvedOptions().timeZone)}"></label><button class="btn" type="button" data-schedule-action="create">Schedule proposal</button></div>` : ""}</section>`;
}

const RUN_NEEDS: Record<string, string> = {
  agent: `<a href="${routeHref({ view: "settings", page: "agent-accounts" })}">an agent account</a>`,
  machine: `<a href="${routeHref({ view: "workspace", page: "issue-vms" })}">a machine to run on</a>`,
};

function renderMissing(local: LocalWork | undefined): string {
  const needs = (local?.missing ?? []).flatMap((need) => RUN_NEEDS[need] ?? []);
  return needs.length
    ? `<p class="ds-hint">You can save work for later now. To run it, Paws still needs ${needs.join(" and ")}.</p>`
    : "";
}

function repositoryHint({ local, repositories }: NewWorkOptions): string {
  if (local?.codeRefusal)
    return "This Paws has no repository yet. Add a folder of this computer below, or connect GitHub in Workspace › Integrations.";
  const later = "Leave it on Choose later and Paws asks which one to use.";
  if (!local?.folders.length) return later;
  return repositories.length
    ? `Only committed work of a folder is copied. ${later}`
    : `Only committed work is copied. ${later}`;
}

/* Why: The only choice there is starts selected. */
function repositoryOptions({ repositories, local }: NewWorkOptions): string {
  const choices = [
    ...repositories.map((name) => [name, name] as const),
    ...(local?.folders ?? []).map(
      ({ id, name, branch }) => [id, `${name} (branch ${branch})`] as const,
    ),
  ];
  const only = choices.length === 1;
  const rows = choices.map(
    ([value, label]) =>
      `<option${only ? " selected" : ""} value="${esc(value)}">${esc(label)}</option>`,
  );
  return `<option value=""${only ? "" : " selected"}>Choose later</option>${rows.join("")}`;
}

function modeHint({ local, repositories }: NewWorkOptions): string {
  if (!local) return "";
  if (local.codeRefusal !== null) return local.codeRefusal;
  if (!local.folders.length) return "Paws opens a pull request in the repository.";
  return repositories.length
    ? "In a repository, Paws opens a pull request. In a folder, code is changed in Paws' copy, not in your folder."
    : "Code is changed in Paws' copy, not in your folder.";
}

const modeOptions = (options: NewWorkOptions): string =>
  options.modes
    .map(
      (mode) =>
        `<option value="${esc(mode)}"${mode === defaultNewWorkMode(options) ? " selected" : ""}>${esc(modeLabel(mode, (options.local?.folders.length ?? 0) > 0))}</option>`,
    )
    .join("");

export function renderNewWork(options: NewWorkOptions): string {
  const modeNote = modeHint(options);
  const priorities = PROPOSED_PRIORITIES.map(
    (priority) =>
      `<option value="${esc(priority)}"${priority === "normal" ? " selected" : ""}>${esc(PRIORITY_LABELS[priority])}</option>`,
  ).join("");
  const row = (label: string, name: string, hint: string, control: string) =>
    settingsRow({ label, controlId: `new-work-${name}`, ...(hint ? { hint } : {}) }, control);
  const field = (name: string, hint = true) =>
    `id="new-work-${name}" name="${name}"${hint ? ` aria-describedby="new-work-${name}-hint"` : ""}`;
  const proposals = renderProposalList(options.proposals ?? [], options.local?.folders);
  const templates = renderTemplateList(options.templates ?? [], options.local?.folders);
  return renderWorkPanel({
    id: NEW_WORK_PANEL,
    title: "New work",
    submit: "Start work",
    actions:
      '<button type="button" class="btn" data-new-work-discard hidden>Discard draft</button><button type="button" class="btn" data-new-work-save>Save for later</button><button type="button" class="btn" data-new-work-template>Save as template</button>',
    rows: [
      `<div class="work-panel-note" data-new-work-missing>${renderMissing(options.local)}</div>`,
      row(
        "Title",
        "title",
        "",
        `<input ${field("title", false)} required maxlength="200" autocomplete="off" />`,
      ),
      row(
        "Brief",
        "brief",
        "What Paws should do, and why.",
        `<textarea ${field("brief")} required maxlength="16384" rows="5"></textarea>`,
      ),
      row(
        "Acceptance criteria",
        "acceptanceCriteria",
        "Optional. What has to be true when the work is done.",
        `<textarea ${field("acceptanceCriteria")} maxlength="16384" rows="3"></textarea>`,
      ),
      row(
        "Repository",
        "repository",
        repositoryHint(options),
        `<select ${field("repository")}>${repositoryOptions(options)}</select>`,
      ),
      options.local
        ? `<div data-new-work-folders>${renderLocalFolders(options.local.folders)}</div>`
        : "",
      row(
        "Mode",
        "mode",
        modeNote,
        `<select ${field("mode", modeNote !== "")}>${modeOptions(options)}</select>`,
      ),
      row(
        "Priority",
        "proposedPriority",
        "Higher priority saved proposals are listed first. This does not change how work runs.",
        `<select ${field("proposedPriority")}>${priorities}</select>`,
      ),
      row(
        "Template name",
        "templateName",
        "Optional. Used when saving this brief as a template.",
        `<input ${field("templateName")} maxlength="200" autocomplete="off" />`,
      ),
      row(
        "Files",
        "file",
        NEW_WORK_FILES_HINT,
        `<input type="file" ${field("file")} multiple /><ul class="work-panel-files" role="list" data-new-work-files></ul>`,
      ),
      `<div data-new-work-proposals>${proposals}</div>`,
      `<div data-new-work-templates>${templates}</div>`,
      `<div data-new-work-schedules>${renderSchedules(options.proposals ?? [], options.schedules ?? [])}</div>`,
    ].join(""),
  });
}

export function renderChosenFiles(files: readonly Pick<File, "name" | "size">[]): string {
  return files
    .map(
      (file) => `<li><span>${esc(file.name)}</span><small>${esc(fileSize(file.size))}</small></li>`,
    )
    .join("");
}

const NEW_WORK_FILES_HINT =
  "Optional. The agent can read them. Up to 10 files, 10 MiB each and 15 MiB in all: pictures, MP4 and WebM videos, PDF, and text such as Markdown, CSV and JSON.";

export function newWorkBody(fields: NewWorkFields, clientToken: string) {
  return {
    clientToken,
    title: fields.title,
    brief: fields.brief,
    acceptanceCriteria: fields.acceptanceCriteria.trim() ? fields.acceptanceCriteria : null,
    repository: fields.repository || null,
    mode: fields.mode || "code",
    proposedPriority: priorityOf(fields.proposedPriority),
  };
}

function proposalFieldBody(fields: NewWorkFields) {
  return {
    title: fields.title.trim(),
    brief: fields.brief.trim(),
    acceptanceCriteria: fields.acceptanceCriteria.trim() || null,
    repository: fields.repository.trim() || null,
    mode: fields.mode || "code",
    proposedPriority: priorityOf(fields.proposedPriority),
  };
}

export type NewWorkSubmit = ((
  fields: NewWorkFields,
) => Promise<{ ok: true; key: string } | { ok: false; error: string }>) & {
  reset(): void;
};

/* Why: Sends the form. One client token is kept until a submit succeeds, so a double click or a retry after a lost answer starts the same item. */
export type NewWorkSend = (path: string, init: RequestInit) => Promise<Response>;

export function createNewWorkSubmit(
  send: NewWorkSend,
  csrf: () => string,
  token: () => string,
): NewWorkSubmit {
  let clientToken: string | null = null;
  let pending: ReturnType<NewWorkSubmit> | null = null;
  const submit = ((fields: NewWorkFields) => {
    if (pending) return pending;
    clientToken ??= token();
    const body = newWorkBody(fields, clientToken);
    pending = (async () => {
      try {
        const response = await send(
          NEW_WORK_API_PATH,
          newWorkRequest(body, fields.files ?? [], csrf()),
        );
        const answer: unknown = await response.json().catch(() => null);
        const answerRecord =
          typeof answer === "object" && answer !== null ? (answer as Record<string, unknown>) : {};
        if (!response.ok) {
          if (response.status === 401) clearAllTextDrafts();
          return {
            ok: false as const,
            error:
              typeof answerRecord["error"] === "string"
                ? answerRecord["error"]
                : "The work could not start.",
          };
        }
        if (typeof answerRecord["key"] !== "string")
          return { ok: false as const, error: "Paws returned no work item." };
        clientToken = null;
        return { ok: true as const, key: answerRecord["key"] };
      } catch (error) {
        journalCaught(error, "new-work.submit.fetch", null);
        return { ok: false as const, error: "Could not reach Paws. Try again." };
      } finally {
        pending = null;
      }
    })();
    return pending;
  }) as NewWorkSubmit;
  submit.reset = () => {
    if (pending === null) clientToken = null;
  };
  return submit;
}

/* Why: The submit request: JSON, or with files a multipart form whose `work` field holds the same JSON. The browser sets the multipart boundary, so the form sets no content type. */
function newWorkRequest(
  body: ReturnType<typeof newWorkBody>,
  files: readonly File[],
  csrf: string,
): RequestInit {
  if (files.length === 0)
    return {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-paws-csrf": csrf },
      body: JSON.stringify(body),
    };
  const form = new FormData();
  form.set("work", JSON.stringify(body));
  for (const file of files) form.append("file", file, file.name);
  return { method: "POST", headers: { "x-paws-csrf": csrf }, body: form };
}

async function postProposal(
  body: unknown,
): Promise<{ ok: true; proposal: ProposedWork } | { ok: false; error: string }> {
  try {
    const response = await fetch(NEW_WORK_PROPOSALS_PATH, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-paws-csrf": readCsrfToken(document) },
      body: JSON.stringify(body),
    });
    const answer: unknown = await response.json().catch(() => null);
    if (!response.ok) {
      if (response.status === 401) clearAllTextDrafts();
      const error =
        record(answer) && typeof answer["error"] === "string"
          ? answer["error"]
          : "Paws could not save that. Try again.";
      return { ok: false, error };
    }
    const proposal = parsedProposal(answer);
    if (proposal === null) return { ok: false, error: "Paws returned no work item." };
    return { ok: true, proposal };
  } catch (error) {
    journalCaught(error, "new-work.proposal.fetch", null);
    return { ok: false, error: "Could not reach Paws. Try again." };
  }
}

function templateReuse(template: WorkTemplate, options: NewWorkOptions): NewWorkFields {
  const repository = offeredRepository(options, template.repository);
  const mode = template.mode;
  return {
    title: template.title,
    brief: template.brief,
    acceptanceCriteria: template.acceptanceCriteria ?? "",
    repository,
    mode,
  };
}

async function sendTemplate(
  path: string,
  method: "POST" | "PUT" | "DELETE",
  body?: unknown,
): Promise<{ ok: true; template: WorkTemplate | null } | { ok: false; error: string }> {
  try {
    const response = await fetch(path, {
      method,
      headers: {
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        "x-paws-csrf": readCsrfToken(document),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const answer: unknown = await response.json().catch(() => null);
    if (!response.ok)
      return {
        ok: false,
        error:
          record(answer) && typeof answer["error"] === "string"
            ? answer["error"]
            : "Paws could not save that template. Try again.",
      };
    if (method === "DELETE") return { ok: true, template: null };
    const template = parsedTemplate(answer);
    return template ? { ok: true, template } : { ok: false, error: "Paws returned no template." };
  } catch (error) {
    journalCaught(error, "new-work.template.fetch", null);
    return { ok: false, error: "Could not reach Paws. Try again." };
  }
}

export function createNewWork(
  open: (key: string) => Promise<void>,
  onProposalsChanged?: () => void,
) {
  // Security: A session refresh can change readers without unloading the page. Keep fetched data and pending replies with their original panel.
  let reader = workspaceReader();
  let panel = readerPanel(open, onProposalsChanged);
  function resetReader() {
    if (reader === workspaceReader()) return;
    panel.detach();
    reader = workspaceReader();
    panel = readerPanel(open, onProposalsChanged);
  }
  return {
    resetReader,
    get saved() {
      return reader === workspaceReader() ? panel.saved : null;
    },
    reuse(fields: NewWorkFields) {
      if (reader === workspaceReader()) panel.reuse(fields);
    },
    repositoryName: (repository: string) => panel.repositoryName(repository),
    openProposal(itemId: string, action: "edit" | "start") {
      if (reader === workspaceReader()) panel.openProposal(itemId, action);
    },
    mount(...args: Parameters<typeof panel.mount>) {
      resetReader();
      panel.mount(...args);
    },
  };
}

function readerPanel(open: (key: string) => Promise<void>, onProposalsChanged?: () => void) {
  let root: HTMLElement | null = null;
  let checked = false;
  let options: NewWorkOptions | null = null;
  let proposals: ProposedWork[] = [];
  let templates: WorkTemplate[] = [];
  let schedules: Schedule[] = [];
  let editing: ProposedWork | null = null;
  let editingTemplate: WorkTemplate | null = null;
  let local = false;
  let visible = true;
  let saveToken: string | null = null;
  let changes = 0;
  let templateChanges = 0;
  let busy = false;
  let openedFirst = false;
  let folderAt: string | undefined;
  const submit = createNewWorkSubmit(
    (path, init) => fetch(path, init),
    () => readCsrfToken(document),
    () => crypto.randomUUID(),
  );
  return {
    detach() {
      if (root) {
        root.removeEventListener("click", handleClick);
        root.hidden = true;
        renderMarkup(root, "", { preserveEdits: false });
      }
      root = null;
      local = false;
    },
    get saved() {
      return local && options !== null ? proposals : null;
    },
    repositoryName: (repository: string) => repositoryLabel(repository, options?.local?.folders),
    reuse(fields: NewWorkFields) {
      if (!root || busy || !options || !local || !visible) return;
      const form = root.querySelector("form");
      const panel = root.querySelector<HTMLElement>(".work-panel");
      if (!form || !panel) return;
      const draft = readNewWorkDraft(options);
      if (
        (draft || form.querySelector<HTMLInputElement>('input[type="file"]')?.files?.length) &&
        !window.confirm("Replace your current New work draft with this issue?")
      )
        return;
      clearEditing();
      editingTemplate = null;
      const next = {
        ...fields,
        repository: offeredRepository(options, fields.repository),
        mode: options.modes.includes(fields.mode) ? fields.mode : defaultNewWorkMode(options),
      };
      loadFields(form, next);
      form.dispatchEvent(new Event("input", { bubbles: true }));
      panel.showPopover();
      form.querySelector<HTMLInputElement>('[name="title"]')?.focus();
    },
    openProposal(itemId: string, action: "edit" | "start") {
      if (busy || !local || !visible || !proposals.some((entry) => entry.itemId === itemId)) return;
      const panel = root?.querySelector<HTMLElement>(".work-panel");
      if (!panel) return;
      panel.showPopover();
      if (action === "edit") editProposal(itemId);
      else void decideProposal(itemId, action);
    },
    mount(element: HTMLElement, engineUrl: string | null, source: string | undefined, show = true) {
      const fresh = root !== element;
      if (fresh) root?.removeEventListener("click", handleClick);
      root = element;
      if (fresh) {
        editing = null;
        editingTemplate = null;
      }
      visible = show;
      local =
        engineUrl !== null && new URL(engineUrl).origin === location.origin && source === "live";
      element.hidden = !local || options === null || !visible;
      if (fresh && options !== null) attach(element, options);
      offer();
      openFirst();
      if (!local || checked) return;
      checked = true;
      void fetch(NEW_WORK_API_PATH, { cache: "no-store", headers: { Accept: "application/json" } })
        .then(async (response) => (response.ok ? (response.json() as Promise<unknown>) : null))
        .then((body) => {
          options = parseNewWorkOptions(body);
          if (!root || options === null) return;
          attach(root, options);
          root.hidden = !local || !visible;
          offer();
          openFirst();
          void loadProposals();
          void loadTemplates();
          void loadSchedules();
        })
        .catch((caughtError1) => {
          journalCaught(caughtError1, "new-work.mount.then", null);
          return undefined;
        });
    },
  };

  function offer(): void {
    offerWorkPanel(NEW_WORK_PANEL, local && visible && options !== null);
  }

  /* Why: A local Paws with no work yet opens here, because nothing else on it can be used first. */
  function openFirst(): void {
    if (openedFirst || !local || !visible || !options?.local?.empty || changes > 0) return;
    openedFirst = true;
    root?.querySelector<HTMLElement>(".work-panel")?.showPopover();
  }

  async function fetchOptions(): Promise<NewWorkOptions | null> {
    const response = await fetch(NEW_WORK_API_PATH, {
      cache: "no-store",
      headers: { Accept: "application/json" },
    }).catch(() => null);
    return response?.ok ? parseNewWorkOptions(await response.json().catch(() => null)) : null;
  }

  async function refreshMissing(): Promise<void> {
    if (!options?.local?.missing.length) return;
    const fresh = await fetchOptions();
    if (!fresh?.local || !options.local) return;
    options.local.missing = fresh.local.missing;
    const note = root?.querySelector<HTMLElement>("[data-new-work-missing]");
    if (note) renderMarkup(note, renderMissing(options.local));
  }

  function savedStatus(): string {
    return options?.local?.missing.length
      ? "Saved for later. It can start once Paws has what it needs to run."
      : "Saved for later.";
  }

  function showStatus(message: string): void {
    const status = root?.querySelector<HTMLElement>("[data-panel-status]");
    if (status) status.textContent = message;
  }

  function showError(message: string | null): void {
    if (root) showPanelError(root, message);
  }

  function setBusy(value: boolean): void {
    busy = value;
    const form = root?.querySelector<HTMLFormElement>("form");
    for (const control of form?.querySelectorAll<
      HTMLButtonElement | HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement
    >("button, input, select, textarea") ?? []) {
      control.disabled = value;
    }
  }

  function attach(element: HTMLElement, shown: NewWorkOptions): void {
    renderMarkup(element, renderNewWork({ ...shown, proposals, templates, schedules }));
    focusOnOpen(element);
    const form = element.querySelector<HTMLFormElement>("form");
    const discard = element.querySelector<HTMLButtonElement>("[data-new-work-discard]");
    restoreDraft(form, shown);
    const saveDraft = () => {
      if (!form || editing !== null || editingTemplate !== null || !local || !options) return;
      const data = new FormData(form);
      const field = (name: string) => String(data.get(name) ?? "");
      const draft = {
        title: field("title"),
        brief: field("brief"),
        acceptanceCriteria: field("acceptanceCriteria"),
        repository: field("repository"),
        mode: field("mode"),
        proposedPriority: priorityOf(field("proposedPriority")),
      };
      writeNewWorkDraft(draft, options);
      if (discard) discard.hidden = isNewWorkDraftEmpty(draft, options);
    };
    form?.addEventListener("input", saveDraft);
    form?.addEventListener("change", saveDraft);
    discard?.addEventListener("click", () => {
      if (editing !== null || editingTemplate !== null) return;
      writeTextDraft(newWorkDraftTarget(), null);
      form?.reset();
      showFiles([]);
      showError(null);
      discard.hidden = true;
    });
    form?.addEventListener("keydown", (event) => {
      // Why: Enter in the folder's fields adds the folder and does not start the work.
      const field = event.target as HTMLElement | null;
      if (event.key !== "Enter" || !field?.matches("[data-folder-path], [data-folder-branch]"))
        return;
      event.preventDefault();
      void changeFolders("add", undefined);
    });
    form?.addEventListener("submit", (event) => {
      event.preventDefault();
      void sendFields("start");
    });
    form
      ?.querySelector<HTMLInputElement>('input[type="file"]')
      ?.addEventListener("change", (event) =>
        showFiles([...((event.currentTarget as HTMLInputElement).files ?? [])]),
      );
    form?.closest<HTMLElement>(".work-panel")?.addEventListener("toggle", (event) => {
      const state = (event as Event & { newState?: string }).newState;
      if (state === "open") void refreshMissing();
      if (state === "closed" && (editing !== null || editingTemplate !== null)) {
        if (editing !== null) clearEditing();
        else editingTemplate = null;
        showError(null);
        showStatus("");
      }
    });
    element.addEventListener("click", handleClick);
  }

  function handleClick(event: Event): void {
    const target = event.target;
    if (target === null || typeof target !== "object" || !("closest" in target)) return;
    const button = (target as Element).closest<HTMLButtonElement>("button");
    if (!button || !root?.contains(button)) return;
    if (button.hasAttribute("data-new-work-save")) {
      event.preventDefault();
      void sendFields("save");
      return;
    }
    if (button.hasAttribute("data-new-work-template")) {
      event.preventDefault();
      void saveTemplate();
      return;
    }
    const scheduleAction = button.dataset["scheduleAction"];
    if (scheduleAction) {
      void changeSchedule(
        scheduleAction,
        button.closest<HTMLElement>("[data-schedule-id]")?.dataset["scheduleId"],
      );
      return;
    }
    const folderAction = button.dataset["folderAction"];
    if (folderAction) {
      const path = button.dataset["folderAt"];
      if (folderAction === "browse" || folderAction === "open") void browseFolders(button, path);
      else if (folderAction === "close") closePicker();
      else if (folderAction === "pick") void pickFolder(button, path ?? "");
      else
        void changeFolders(
          folderAction,
          button.closest<HTMLElement>("[data-local-folder]")?.dataset["localFolder"],
        );
      return;
    }
    const action = button.dataset["proposalAction"];
    const itemId = button.closest<HTMLElement>("[data-proposal-item]")?.dataset["proposalItem"];
    if (action && itemId) {
      event.preventDefault();
      if (action === "edit") editProposal(itemId);
      else void decideProposal(itemId, action);
      return;
    }
    const templateAction = button.dataset["templateAction"];
    const templateId = button.closest<HTMLElement>("[data-template-item]")?.dataset["templateItem"];
    if (!templateAction || !templateId) return;
    event.preventDefault();
    if (templateAction === "edit" || templateAction === "reuse")
      void loadTemplate(templateId, templateAction === "edit");
    else if (templateAction === "remove") void removeTemplate(templateId);
  }

  function restoreDraft(form: HTMLFormElement | null, shown: NewWorkOptions): void {
    if (!form || !local) return;
    const draft = readNewWorkDraft(shown);
    for (const [name, value] of Object.entries(draft ?? {})) {
      const field = form.querySelector<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(
        `[name="${name}"]`,
      );
      if (field && typeof value === "string") field.value = value;
    }
    const discard = root?.querySelector<HTMLButtonElement>("[data-new-work-discard]");
    if (discard) discard.hidden = !draft;
  }

  function clearNewDraft(): void {
    writeTextDraft(newWorkDraftTarget(), null);
    const discard = root?.querySelector<HTMLButtonElement>("[data-new-work-discard]");
    if (discard) discard.hidden = true;
  }

  function showFiles(files: readonly File[]): void {
    const list = root?.querySelector("[data-new-work-files]");
    if (list) list.innerHTML = renderChosenFiles(files);
  }

  async function loadProposals(): Promise<void> {
    let before = changes;
    while (true) {
      const response = await fetch(NEW_WORK_PROPOSALS_PATH, {
        cache: "no-store",
        headers: { Accept: "application/json" },
      }).catch(() => null);
      if (!response?.ok) return;
      const list = parseProposals(await response.json().catch(() => null));
      if (changes !== before) {
        before = changes;
        continue;
      }
      proposals = list;
      paintProposals();
      return;
    }
  }

  function paintProposals(): void {
    const list = root?.querySelector<HTMLElement>("[data-new-work-proposals]");
    if (list) renderMarkup(list, renderProposalList(proposals, options?.local?.folders));
    paintSchedules();
    if (root) onProposalsChanged?.();
  }

  function paintSchedules(): void {
    const list = root?.querySelector<HTMLElement>("[data-new-work-schedules]");
    if (list) renderMarkup(list, renderSchedules(proposals, schedules));
  }

  async function loadSchedules(): Promise<void> {
    try {
      const response = await fetch(SCHEDULES_PATH, { cache: "no-store" });
      if (!response.ok) return;
      const body = (await response.json()) as { schedules?: Schedule[] };
      schedules = Array.isArray(body.schedules) ? body.schedules : [];
      paintSchedules();
    } catch (error) {
      journalCaught(error, "new-work.schedules.load", null);
    }
  }

  async function changeSchedule(action: string, id?: string): Promise<void> {
    if (busy || !root) return;
    const value = (name: string) =>
      root?.querySelector<HTMLInputElement | HTMLSelectElement>(`[data-schedule-${name}]`)?.value ??
      "";
    const source = proposals.find((p) => p.itemId === value("source"));
    if (action === "create" && !source) return;
    if (action !== "create" && !id) return;
    const body =
      action === "create" && source
        ? {
            itemId: source.itemId,
            version: source.version,
            frequency: value("frequency"),
            localTime: value("time"),
            timeZone: value("zone"),
          }
        : { action };
    showError(null);
    setBusy(true);
    try {
      const response = await fetch(
        action === "create" ? SCHEDULES_PATH : `${SCHEDULES_PATH}/${encodeURIComponent(id!)}`,
        {
          method: action === "create" ? "POST" : "PATCH",
          headers: { "Content-Type": "application/json", "x-paws-csrf": readCsrfToken(document) },
          body: JSON.stringify(body),
        },
      );
      if (!response.ok) {
        const error = (await response.json().catch(() => null)) as { error?: string } | null;
        showError(error?.error ?? "Paws could not save the schedule.");
        return;
      }
      await loadSchedules();
      showStatus("Schedule saved.");
    } catch (error) {
      journalCaught(error, "new-work.schedules.save", null);
      showError("Could not reach Paws. Try again.");
    } finally {
      setBusy(false);
    }
  }

  async function loadTemplates(): Promise<void> {
    const before = templateChanges;
    const response = await fetch(NEW_WORK_TEMPLATES_PATH, {
      cache: "no-store",
      headers: { Accept: "application/json" },
    }).catch(() => null);
    if (!response?.ok) return;
    const list = parseTemplates(await response.json().catch(() => null));
    if (before !== templateChanges) return;
    templates = list;
    paintTemplates();
  }

  function paintTemplates(): void {
    const list = root?.querySelector<HTMLElement>("[data-new-work-templates]");
    if (list) renderMarkup(list, renderTemplateList(templates, options?.local?.folders));
  }

  function updateTemplate(next: WorkTemplate, remove = false): void {
    templateChanges++;
    templates = remove
      ? templates.filter((entry) => entry.id !== next.id)
      : templates.some((entry) => entry.id === next.id)
        ? templates.map((entry) => (entry.id === next.id ? next : entry))
        : [...templates, next];
    paintTemplates();
  }

  function setField(form: HTMLFormElement, name: string, value: string): void {
    const field = form.querySelector<HTMLInputElement | HTMLSelectElement>(`[name="${name}"]`);
    if (field) field.value = value;
  }

  function loadFields(
    form: HTMLFormElement,
    fields: Pick<NewWorkFields, "title" | "brief" | "acceptanceCriteria" | "repository" | "mode">,
    name?: string,
  ): void {
    if (name !== undefined) setField(form, "templateName", name);
    for (const key of ["title", "brief", "acceptanceCriteria", "repository", "mode"] as const)
      setField(form, key, fields[key]);
    const file = form.querySelector<HTMLInputElement>('input[type="file"]');
    if (file) file.value = "";
    showFiles([]);
    saveToken = null;
    submit.reset();
  }

  async function loadTemplate(itemId: string, edit: boolean): Promise<void> {
    if (busy) return;
    const form = root?.querySelector<HTMLFormElement>("form");
    if (!root || !form) return;
    showError(null);
    showStatus("");
    setBusy(true);
    try {
      const [templateResponse, optionResponse] = await Promise.all([
        fetch(NEW_WORK_TEMPLATES_PATH, {
          cache: "no-store",
          headers: { Accept: "application/json" },
        }).catch(() => null),
        fetch(NEW_WORK_API_PATH, {
          cache: "no-store",
          headers: { Accept: "application/json" },
        }).catch(() => null),
      ]);
      if (!templateResponse?.ok) {
        showError("Could not check your templates. Try again.");
        return;
      }
      const freshTemplates = parseTemplates(await templateResponse.json().catch(() => null));
      const template = freshTemplates.find((entry) => entry.id === itemId);
      if (!template) {
        showError("Paws has no such template in this workspace.");
        return;
      }
      const fresh = optionResponse?.ok
        ? parseNewWorkOptions(await optionResponse.json().catch(() => null))
        : null;
      if (fresh === null) {
        showError("Could not check your repositories and modes. Try again.");
        return;
      }
      if (!local || root?.querySelector("form") !== form) return;
      if (!fresh.modes.includes(template.mode)) {
        showError("This template's mode is no longer available. Your draft has not changed.");
        return;
      }
      templateChanges++;
      templates = freshTemplates;
      paintTemplates();
      options = fresh;
      const fields = templateReuse(template, fresh);
      paintChoices(form, fresh);
      editing = null;
      editingTemplate = edit ? template : null;
      loadFields(form, fields, edit ? template.name : "");
      setField(form, "proposedPriority", "normal");
      if (!edit) writeNewWorkDraft({ ...fields, proposedPriority: "normal" }, fresh);
      const discard = root?.querySelector<HTMLButtonElement>("[data-new-work-discard]");
      if (discard) discard.hidden = edit;
      showStatus(edit ? "Editing template." : "Template loaded. Review it before starting.");
      form.querySelector<HTMLElement>('[name="title"]')?.focus();
    } finally {
      setBusy(false);
    }
  }

  async function saveTemplate(): Promise<void> {
    if (busy) return;
    const form = root?.querySelector<HTMLFormElement>("form");
    if (!root || !form) return;
    const data = new FormData(form);
    const text = (name: string) => {
      const value = data.get(name);
      return typeof value === "string" ? value : "";
    };
    const name = text("templateName").trim() || text("title").trim();
    const target = editingTemplate;
    showError(null);
    showStatus("");
    setBusy(true);
    try {
      const result = await sendTemplate(
        target === null
          ? NEW_WORK_TEMPLATES_PATH
          : `${NEW_WORK_TEMPLATES_PATH}/${encodeURIComponent(target.id)}`,
        target === null ? "POST" : "PUT",
        {
          name,
          title: text("title"),
          brief: text("brief"),
          acceptanceCriteria: text("acceptanceCriteria").trim() || null,
          repository: text("repository") || null,
          mode: text("mode") || "code",
        },
      );
      if (!result.ok) return showError(result.error);
      if (result.template) updateTemplate(result.template);
      editingTemplate = null;
      showStatus(target === null ? "Template saved." : "Template updated.");
    } finally {
      setBusy(false);
    }
  }

  async function removeTemplate(itemId: string): Promise<void> {
    if (busy) return;
    const template = templates.find((entry) => entry.id === itemId);
    if (!template) return;
    showError(null);
    showStatus("");
    setBusy(true);
    try {
      const result = await sendTemplate(
        `${NEW_WORK_TEMPLATES_PATH}/${encodeURIComponent(template.id)}`,
        "DELETE",
      );
      if (!result.ok) return showError(result.error);
      updateTemplate(template, true);
      if (editingTemplate?.id === template.id) editingTemplate = null;
      showStatus("Template removed.");
    } finally {
      setBusy(false);
    }
  }

  function repositorySelect(form: HTMLFormElement): HTMLSelectElement | null {
    return form.querySelector<HTMLSelectElement>('[name="repository"]');
  }

  function paintChoices(form: HTMLFormElement, shown: NewWorkOptions): void {
    const repository = repositorySelect(form);
    if (repository) repository.innerHTML = repositoryOptions(shown);
    const mode = form.querySelector<HTMLSelectElement>('[name="mode"]');
    if (mode) mode.innerHTML = modeOptions(shown);
    const repositoryNote = form.querySelector("#new-work-repository-hint");
    if (repositoryNote) repositoryNote.textContent = repositoryHint(shown);
    const modeNote = form.querySelector("#new-work-mode-hint");
    if (modeNote) modeNote.textContent = modeHint(shown);
  }

  function folderPicker(): HTMLElement | null {
    return root?.querySelector<HTMLElement>("[data-folder-picker]") ?? null;
  }

  function closePicker(): void {
    const picker = folderPicker();
    if (busy || !picker) return;
    renderMarkup(picker, FOLDER_PICKER_BUTTON);
    picker.querySelector("button")?.focus();
  }

  /* Why: Without a path the list starts where the owner last was, or in their home folder. */
  async function browseFolders(button: HTMLButtonElement, path = folderAt): Promise<void> {
    const picker = folderPicker();
    if (busy || !picker) return;
    showError(null);
    showStatus("Reading the folders…");
    setBusy(true);
    const answer = await listFolders(path ?? null).finally(() => setBusy(false));
    if (folderPicker() !== picker) return;
    showStatus("");
    if (answer.ok) {
      folderAt = answer.list.folder.path;
      renderMarkup(picker, renderFolderPicker(answer.list));
      picker.querySelector<HTMLElement>("[data-folder-here]")?.focus();
    } else {
      folderAt = undefined;
      showError(answer.error);
      button.focus();
    }
  }

  async function pickFolder(button: HTMLButtonElement, path: string): Promise<void> {
    if (busy) return;
    await changeFolders("add", undefined, path);
    // Why: The focus goes to the choice that was made. After a refusal it stays on the folder.
    const form = root?.querySelector<HTMLFormElement>("form");
    if (button.isConnected) button.focus();
    else if (form) repositorySelect(form)?.focus();
  }

  async function changeFolders(
    action: string,
    id: string | undefined,
    picked?: string,
  ): Promise<void> {
    if (busy || !root) return;
    const form = root.querySelector<HTMLFormElement>("form");
    const section = root.querySelector<HTMLElement>("[data-new-work-folders]");
    if (!form || !section) return;
    const typed = (name: string) =>
      section.querySelector<HTMLInputElement>(`[data-folder-${name}]`)?.value.trim() ?? "";
    const path = picked ?? typed("path");
    if (action === "add" && !path) return showError("Give the folder's full path.");
    showError(null);
    showStatus(action === "add" ? "Copying the committed work…" : "");
    setBusy(true);
    try {
      const result =
        action === "add"
          ? await addLocalFolder(path, typed("branch"))
          : await removeLocalFolder(id ?? "");
      if (!result.ok) {
        showStatus("");
        return showError(result.error);
      }
      const fresh = await fetchOptions();
      if (!fresh?.local || root?.querySelector("form") !== form) return;
      const kept = result.folder?.id ?? repositorySelect(form)?.value ?? "";
      const modeKept = form.querySelector<HTMLSelectElement>('[name="mode"]')?.value ?? "";
      const codeIsNew = !options?.modes.includes("code") && fresh.modes.includes("code");
      options = fresh;
      paintChoices(form, fresh);
      setField(form, "repository", offeredRepository(fresh, kept));
      setField(
        form,
        "mode",
        !codeIsNew && fresh.modes.includes(modeKept) ? modeKept : defaultNewWorkMode(fresh),
      );
      renderMarkup(section, renderLocalFolders(fresh.local.folders), { preserveEdits: false });
      paintProposals();
      paintTemplates();
      form.dispatchEvent(new Event("input", { bubbles: true }));
      showStatus(
        result.folder
          ? `Added ${result.folder.name}. Only committed work is copied.`
          : "Removed. Work that already uses this folder goes on.",
      );
    } finally {
      setBusy(false);
    }
  }

  function editProposal(itemId: string): void {
    if (busy) return;
    const proposal = proposals.find((entry) => entry.itemId === itemId);
    const form = root?.querySelector<HTMLFormElement>("form");
    if (!proposal || !form) return;
    editingTemplate = null;
    setField(form, "templateName", "");
    editing = proposal;
    const discard = root?.querySelector<HTMLButtonElement>("[data-new-work-discard]");
    if (discard) discard.hidden = true;
    const select = repositorySelect(form);
    for (const old of form.querySelectorAll("option[data-proposal-repository]")) old.remove();
    if (
      select &&
      proposal.repository !== null &&
      ![...select.options].some((option) => option.value === proposal.repository)
    ) {
      const option = document.createElement("option");
      option.value = proposal.repository;
      option.textContent = proposal.repository.startsWith("local:")
        ? repositoryLabel(proposal.repository)
        : `${proposal.repository} (not connected)`;
      option.dataset["proposalRepository"] = "";
      select.append(option);
    }
    const set = (name: string, value: string) => {
      const field = form.querySelector<HTMLInputElement | HTMLSelectElement>(`[name="${name}"]`);
      if (field) field.value = value;
    };
    set("title", proposal.title);
    set("brief", proposal.brief);
    set("acceptanceCriteria", proposal.acceptanceCriteria ?? "");
    set("repository", proposal.repository ?? "");
    set("mode", proposal.mode);
    set("proposedPriority", priorityOf(proposal.proposedPriority));
    const file = form.querySelector<HTMLInputElement>('input[type="file"]');
    if (file) file.value = "";
    showFiles([]);
    showError(null);
    showStatus("");
    form.querySelector<HTMLElement>('[name="title"]')?.focus();
  }

  function clearEditing(): void {
    editing = null;
    const form = root?.querySelector<HTMLFormElement>("form");
    for (const old of form?.querySelectorAll("option[data-proposal-repository]") ?? [])
      old.remove();
    form?.reset();
    if (options) restoreDraft(form ?? null, options);
  }

  function updateProposal(next: ProposedWork, remove = false): void {
    changes++;
    const updated = remove
      ? proposals.filter((entry) => entry.itemId !== next.itemId)
      : proposals.some((entry) => entry.itemId === next.itemId)
        ? proposals.map((entry) => (entry.itemId === next.itemId ? next : entry))
        : [...proposals, next];
    proposals = updated.sort(compareProposals);
    paintProposals();
  }

  async function sendFields(kind: "start" | "save"): Promise<void> {
    if (busy) return;
    const form = root?.querySelector<HTMLFormElement>("form");
    if (!root || !form) return;
    const data = new FormData(form);
    const text = (name: string) => {
      const value = data.get(name);
      return typeof value === "string" ? value : "";
    };
    const fields: NewWorkFields = {
      title: text("title"),
      brief: text("brief"),
      acceptanceCriteria: text("acceptanceCriteria"),
      repository: text("repository"),
      mode: text("mode"),
      proposedPriority: priorityOf(text("proposedPriority") || text("priority")),
      files: data
        .getAll("file")
        .filter((value): value is File => typeof value !== "string" && value.size > 0),
    };
    const target = editing;
    if ((fields.files?.length ?? 0) > 0 && (kind === "save" || target !== null)) {
      showError("Attached files can only be sent when starting new work. Remove them first.");
      return;
    }
    showError(null);
    showStatus("");
    setBusy(true);
    const submitButton = form.querySelector<HTMLButtonElement>('button[type="submit"]');
    const submitLabel = submitButton?.textContent ?? "Start work";
    if (submitButton) submitButton.textContent = kind === "save" ? "Saving…" : "Starting…";
    try {
      if (kind === "save" && target === null) {
        saveToken ??= crypto.randomUUID();
        const result = await postProposal(newWorkBody(fields, saveToken));
        if (!root) return;
        if (!result.ok) return showError(result.error);
        saveToken = null;
        clearNewDraft();
        form.reset();
        showFiles([]);
        editingTemplate = null;
        updateProposal(result.proposal);
        showStatus(savedStatus());
        return;
      }
      if (target !== null) {
        const body = proposalFieldBody(fields);
        const stored = {
          title: target.title,
          brief: target.brief,
          acceptanceCriteria: target.acceptanceCriteria,
          repository: target.repository,
          mode: target.mode,
          proposedPriority: priorityOf(target.proposedPriority),
        };
        let current = target;
        if (JSON.stringify(body) !== JSON.stringify(stored)) {
          const revised = await postProposal({
            itemId: target.itemId,
            version: target.version,
            action: "revise",
            fields: body,
          });
          if (!root) return;
          if (!revised.ok) return showError(revised.error);
          updateProposal(revised.proposal);
          current = revised.proposal;
          if (editing?.itemId === target.itemId) editing = current;
        }
        if (kind === "save") {
          if (editing?.itemId === target.itemId) clearEditing();
          showStatus(savedStatus());
          return;
        }
        const started = await postProposal({
          itemId: current.itemId,
          version: current.version,
          action: "start",
        });
        if (!root) return;
        if (!started.ok) return showError(started.error);
        updateProposal(started.proposal, true);
        if (editing?.itemId === target.itemId) clearEditing();
        showFiles([]);
        closeWorkPanel(NEW_WORK_PANEL);
        await open(started.proposal.key);
        return;
      }
      const result = await submit(fields);
      if (!root) return;
      if (!result.ok) return showError(result.error);
      clearNewDraft();
      form.reset();
      showFiles([]);
      editingTemplate = null;
      closeWorkPanel(NEW_WORK_PANEL);
      await open(result.key);
    } finally {
      if (submitButton) submitButton.textContent = submitLabel;
      setBusy(false);
    }
  }

  async function decideProposal(itemId: string, action: string): Promise<void> {
    if (busy) return;
    // Invariant: Starting the row being edited must submit the same versioned edits as the form.
    if (action === "start" && editing?.itemId === itemId) return sendFields("start");
    const proposal = proposals.find((entry) => entry.itemId === itemId);
    if (!proposal) return;
    showError(null);
    showStatus("");
    setBusy(true);
    try {
      const result = await postProposal({
        itemId: proposal.itemId,
        version: proposal.version,
        action,
      });
      if (!root) return;
      if (!result.ok) return showError(result.error);
      updateProposal(result.proposal, true);
      if (editing?.itemId === itemId) clearEditing();
      if (action === "dismiss") {
        showStatus("Dismissed.");
        return;
      }
      showFiles([]);
      closeWorkPanel(NEW_WORK_PANEL);
      await open(result.proposal.key);
    } finally {
      setBusy(false);
    }
  }
}

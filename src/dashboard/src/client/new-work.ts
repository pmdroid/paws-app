import { journalCaught } from "../journal";
import { renderMarkup } from "./theme";
import { esc } from "./format";
import { readCsrfToken } from "./csrf";
import { settingsRow } from "./ui/design-markup";
import { fileSize } from "./work-files";
import { NEW_WORK_PANEL, renderWorkPanel } from "./work-panel";
import { closeWorkPanel, focusOnOpen, offerWorkPanel, showPanelError } from "./work-panel-control";

export const NEW_WORK_API_PATH = "/api/work";
export const NEW_WORK_PROPOSALS_PATH = "/api/work/proposals";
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
  schedules?: Schedule[];
};

export type NewWorkFields = {
  title: string;
  brief: string;
  acceptanceCriteria: string;
  repository: string;
  mode: string;
  /** Files to attach to the work. They are sent with the form and kept before it starts. */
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
};

const MODE_LABELS: Record<string, string> = {
  code: "Change code and open a pull request",
  answer: "Answer a question",
  artifact: "Make a file",
  plan: "Write a plan",
};

/** The form's options, or null when the person may not start work. */
export function parseNewWorkOptions(body: unknown): NewWorkOptions | null {
  if (typeof body !== "object" || body === null) return null;
  const value = body as Record<string, unknown>;
  if (value["canStart"] !== true) return null;
  const strings = (entry: unknown): string[] =>
    Array.isArray(entry) ? entry.filter((item): item is string => typeof item === "string") : [];
  const modes = strings(value["modes"]);
  return { repositories: strings(value["repositories"]), modes: modes.length ? modes : ["code"] };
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
  };
}

export function parseProposals(body: unknown): ProposedWork[] {
  const list = Array.isArray(body) ? body : record(body) ? body["proposals"] : [];
  return Array.isArray(list)
    ? list.map(parsedProposal).filter((proposal): proposal is ProposedWork => proposal !== null)
    : [];
}

export function renderProposalList(proposals: readonly ProposedWork[]): string {
  const item = (proposal: ProposedWork) =>
    `<li class="row" data-proposal-item="${esc(proposal.itemId)}"><div class="flex min-w-0 flex-col gap-1"><div class="flex min-w-0 flex-wrap items-center gap-2"><strong>${esc(proposal.title)}</strong><span class="mono muted">${esc(proposal.key)}</span></div><p class="muted">${esc(proposal.repository ?? "Choose later")} · ${esc(MODE_LABELS[proposal.mode] ?? proposal.mode)}</p></div><div class="row wrap"><button type="button" class="btn sm primary" data-proposal-action="start">Start</button><button type="button" class="btn sm" data-proposal-action="edit">Edit</button><button type="button" class="btn sm" data-proposal-action="dismiss">Dismiss</button></div></li>`;
  const rows = proposals.length
    ? `<ul role="list" class="flex min-w-0 flex-col gap-3">${proposals.map(item).join("")}</ul>`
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

export function renderNewWork(options: NewWorkOptions): string {
  const repositories = options.repositories
    .map((repository) => `<option value="${esc(repository)}">${esc(repository)}</option>`)
    .join("");
  const modes = options.modes
    .map(
      (mode) =>
        `<option value="${esc(mode)}"${mode === "code" ? " selected" : ""}>${esc(MODE_LABELS[mode] ?? mode)}</option>`,
    )
    .join("");
  const only = options.repositories.length === 1;
  const row = (label: string, name: string, hint: string, control: string) =>
    settingsRow({ label, controlId: `new-work-${name}`, ...(hint ? { hint } : {}) }, control);
  const field = (name: string, hint = true) =>
    `id="new-work-${name}" name="${name}"${hint ? ` aria-describedby="new-work-${name}-hint"` : ""}`;
  const proposals = renderProposalList(options.proposals ?? []);
  return renderWorkPanel({
    id: NEW_WORK_PANEL,
    title: "New work",
    submit: "Start work",
    actions: '<button type="button" class="btn" data-new-work-save>Save for later</button>',
    rows: [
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
        "Leave it on Choose later and Paws asks which one to use.",
        `<select ${field("repository")}><option value=""${only ? "" : " selected"}>Choose later</option>${only ? repositories.replace("<option ", "<option selected ") : repositories}</select>`,
      ),
      row("Mode", "mode", "", `<select ${field("mode", false)}>${modes}</select>`),
      row(
        "Files",
        "file",
        NEW_WORK_FILES_HINT,
        `<input type="file" ${field("file")} multiple /><ul class="work-panel-files" role="list" data-new-work-files></ul>`,
      ),
      `<div data-new-work-proposals>${proposals}</div><div data-new-work-schedules>${renderSchedules(options.proposals ?? [], options.schedules ?? [])}</div>`,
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

/** What the New work form says about the files it takes. */
const NEW_WORK_FILES_HINT =
  "Optional. The agent can read them. Up to 10 files, 10 MiB each and 15 MiB in all: pictures, MP4 and WebM videos, PDF, and text such as Markdown, CSV and JSON.";

/** The request body for one submit. The client token makes a repeated submit start one item. */
export function newWorkBody(fields: NewWorkFields, clientToken: string) {
  return {
    clientToken,
    title: fields.title,
    brief: fields.brief,
    acceptanceCriteria: fields.acceptanceCriteria.trim() ? fields.acceptanceCriteria : null,
    repository: fields.repository || null,
    mode: fields.mode || "code",
  };
}

function proposalFieldBody(fields: NewWorkFields) {
  return {
    title: fields.title.trim(),
    brief: fields.brief.trim(),
    acceptanceCriteria: fields.acceptanceCriteria.trim() || null,
    repository: fields.repository.trim() || null,
    mode: fields.mode || "code",
  };
}

export type NewWorkSubmit = (
  fields: NewWorkFields,
) => Promise<{ ok: true; key: string } | { ok: false; error: string }>;

/**
 * Sends the form. One client token is kept until a submit succeeds, so a double click or a retry
 * after a lost answer starts the same item.
 */
export type NewWorkSend = (path: string, init: RequestInit) => Promise<Response>;

export function createNewWorkSubmit(
  send: NewWorkSend,
  csrf: () => string,
  token: () => string,
): NewWorkSubmit {
  let clientToken: string | null = null;
  let pending: ReturnType<NewWorkSubmit> | null = null;
  return (fields) => {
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
        if (!response.ok)
          return {
            ok: false as const,
            error:
              typeof answerRecord["error"] === "string"
                ? answerRecord["error"]
                : "The work could not start.",
          };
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
  };
}

/**
 * The submit request: JSON, or with files a multipart form whose `work` field holds the same JSON.
 * The browser sets the multipart boundary, so the form sets no content type.
 */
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

/** The New work form, opened from the Issues toolbar by members who may start work. */
export function createNewWork(open: (key: string) => Promise<void>) {
  let root: HTMLElement | null = null;
  let checked = false;
  let options: NewWorkOptions | null = null;
  let proposals: ProposedWork[] = [];
  let schedules: Schedule[] = [];
  let editing: ProposedWork | null = null;
  let local = false;
  let visible = true;
  let saveToken: string | null = null;
  let changes = 0;
  let busy = false;
  const submit = createNewWorkSubmit(
    (path, init) => fetch(path, init),
    () => readCsrfToken(document),
    () => crypto.randomUUID(),
  );
  return {
    mount(element: HTMLElement, engineUrl: string | null, source: string | undefined, show = true) {
      const fresh = root !== element;
      root = element;
      if (fresh) editing = null;
      visible = show;
      local =
        engineUrl !== null && new URL(engineUrl).origin === location.origin && source === "live";
      element.hidden = !local || options === null || !visible;
      if (fresh && options !== null) attach(element, options);
      offer();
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
          void loadProposals();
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
    renderMarkup(element, renderNewWork({ ...shown, proposals, schedules }));
    focusOnOpen(element);
    const form = element.querySelector("form");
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
      if (state === "closed" && editing !== null) {
        clearEditing();
        showError(null);
        showStatus("");
      }
    });
    element.addEventListener("click", (event) => {
      const target = event.target;
      if (target === null || typeof target !== "object" || !("closest" in target)) return;
      const button = (target as Element).closest<HTMLButtonElement>("button");
      if (!button || !element.contains(button)) return;
      if (button.hasAttribute("data-new-work-save")) {
        event.preventDefault();
        void sendFields("save");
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
      const action = button.dataset["proposalAction"];
      const itemId = button.closest<HTMLElement>("[data-proposal-item]")?.dataset["proposalItem"];
      if (!action || !itemId) return;
      event.preventDefault();
      if (action === "edit") editProposal(itemId);
      else void decideProposal(itemId, action);
    });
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
    if (list) renderMarkup(list, renderProposalList(proposals));
    paintSchedules();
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

  function repositorySelect(form: HTMLFormElement): HTMLSelectElement | null {
    return form.querySelector<HTMLSelectElement>('[name="repository"]');
  }

  function editProposal(itemId: string): void {
    if (busy) return;
    const proposal = proposals.find((entry) => entry.itemId === itemId);
    const form = root?.querySelector<HTMLFormElement>("form");
    if (!proposal || !form) return;
    editing = proposal;
    const select = repositorySelect(form);
    for (const old of form.querySelectorAll("option[data-proposal-repository]")) old.remove();
    if (
      select &&
      proposal.repository !== null &&
      ![...select.options].some((option) => option.value === proposal.repository)
    ) {
      const option = document.createElement("option");
      option.value = proposal.repository;
      option.textContent = `${proposal.repository} (not connected)`;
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
  }

  function updateProposal(next: ProposedWork, remove = false): void {
    changes++;
    proposals = remove
      ? proposals.filter((entry) => entry.itemId !== next.itemId)
      : proposals.some((entry) => entry.itemId === next.itemId)
        ? proposals.map((entry) => (entry.itemId === next.itemId ? next : entry))
        : [...proposals, next];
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
        if (!result.ok) return showError(result.error);
        saveToken = null;
        form.reset();
        showFiles([]);
        updateProposal(result.proposal);
        showStatus("Saved for later.");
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
        };
        let current = target;
        if (JSON.stringify(body) !== JSON.stringify(stored)) {
          const revised = await postProposal({
            itemId: target.itemId,
            version: target.version,
            action: "revise",
            fields: body,
          });
          if (!revised.ok) return showError(revised.error);
          updateProposal(revised.proposal);
          current = revised.proposal;
          if (editing?.itemId === target.itemId) editing = current;
        }
        if (kind === "save") {
          if (editing?.itemId === target.itemId) clearEditing();
          showStatus("Saved for later.");
          return;
        }
        const started = await postProposal({
          itemId: current.itemId,
          version: current.version,
          action: "start",
        });
        if (!started.ok) return showError(started.error);
        updateProposal(started.proposal, true);
        if (editing?.itemId === target.itemId) clearEditing();
        showFiles([]);
        closeWorkPanel(NEW_WORK_PANEL);
        await open(started.proposal.key);
        return;
      }
      const result = await submit(fields);
      if (!result.ok) return showError(result.error);
      form.reset();
      showFiles([]);
      closeWorkPanel(NEW_WORK_PANEL);
      await open(result.key);
    } finally {
      if (submitButton) submitButton.textContent = submitLabel;
      setBusy(false);
    }
  }

  async function decideProposal(itemId: string, action: string): Promise<void> {
    if (busy) return;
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

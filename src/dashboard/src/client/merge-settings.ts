import { contextFacts, contextLink, contextSection, workspaceContext } from "./workspace-context";
import { journalCaught } from "../journal";
import { MERGE_QUEUE_API_PATH, parseMergeQueueResponse } from "../contract";
import { paintSaveBar, type SaveBarState } from "./settings-save-bar";
import { renderMarkup } from "./theme";
import type {
  HotFile,
  LaneItem,
  MainMoved,
  MergeChoice,
  MergeOrder,
  MergeSettings,
  MergeSettingsView,
} from "../merge-settings";
import { esc } from "./format";
import { environmentHint } from "./env-source";
import { readCsrfToken } from "./csrf";
import { routeHref } from "./route";
import { codeHostMissingRow } from "./plugin-requests";
import { codeHostLabel } from "./running-code-host";
import { settingsChoice, settingsFold, settingsRow, settingsSection } from "./ui/design-markup";

const ORDERS: Record<MergeOrder, string> = {
  queue: "Merge queue: one pull request at a time, in order",
  "ci-green": "Merge each pull request when its CI is green",
};
const MAIN_MOVED: Record<MainMoved, string> = {
  overlap: "Update when main changed the same files or package",
  green: "Merge on green CI without a branch update",
  ci: "Always update the branch and wait for CI",
  closeout: "Always update the branch and run Closeout again",
};
const ORDER_HELP: Record<MergeOrder, string> = {
  queue: "Pull requests in the same repository merge in the order they became ready.",
  "ci-green": "Each pull request merges on its own once its CI is green.",
};
/* Why: Without a running code host the text names none. */
const branchRule = () =>
  `Needs ${codeHostLabel() ?? "the code host"}'s “Require branches to be up to date” rule off`;
const MAIN_MOVED_HELP: Record<MainMoved, () => string> = {
  overlap: () => `${branchRule()} for this repository.`,
  green: () =>
    `Main's new commits are not tested with this change before it merges. ${branchRule()}.`,
  ci: () => "Closeout does not run again after the branch update.",
  closeout: () => "A Closeout re-check starts with a fresh retry budget.",
};

type View = {
  data: MergeSettingsView | null;
  busy: string | null;
  error: string | null;
  field?: string;
  saved: boolean;
  denied?: boolean;
  queue?: LaneItem[];
};

const PARALLEL = [1, 3, 5];

export function laneNames(items: readonly LaneItem[]): string[] {
  const repositories = new Set(items.map((item) => item.repository));
  const names = items.map((item) => {
    const parts =
      repositories.size > 1 ? [item.repository?.split("/").pop() ?? "No repository"] : [];
    if (item.project === null) return [...parts, item.id].join(" · ");
    return [...parts, item.project, item.owner ?? "No owner"].join(" · ");
  });
  return [...new Set(names)];
}

function lanePreview(queue: readonly LaneItem[] | undefined): string {
  if (!queue) return "";
  const names = laneNames(queue);
  return names.length
    ? `Lanes now: ${names.slice(0, 3).join(", ")}${names.length > 3 ? ` and ${names.length - 3} more` : ""}`
    : "No pull request is in the merge queue now.";
}

function lanesSection(data: MergeSettingsView, queue: readonly LaneItem[] | undefined): string {
  const parts = ["Repository", "Project", "Person who delegated the issue"];
  const parallel = data.parallel ?? 1;
  const counts = [...new Set([...PARALLEL, parallel])].sort((a, b) => a - b);
  return `<section id="merge-lanes">${settingsSection("Merge lanes")}${settingsRow(
    {
      label: "Each lane has its own",
      hint: "Pull requests in one lane merge in order. Lanes don't wait for each other.",
    },
    `<div data-design-primitive><ul class="settings-options">${parts.map((part) => `<li>${part}</li>`).join("")}</ul></div><small class="ds-hint" id="merge-lanes-preview">${esc(lanePreview(queue))}</small>`,
  )}${settingsRow(
    { label: "Issues without a project" },
    "<div data-design-primitive><span>Each issue merges on its own</span></div>",
  )}${settingsRow(
    {
      label: "Merges at once in a lane",
      controlId: "merge-parallel",
      hint: "Green pull requests that change none of the same files merge together. If main's CI fails after a batch, the lane merges one at a time until main is green again.",
    },
    `<select id="merge-parallel" name="merge-parallel" aria-describedby="merge-parallel-hint">${counts.map((count) => `<option value="${count}"${count === parallel ? " selected" : ""}>${count}</option>`).join("")}</select>`,
  )}</section>`;
}

function options<T extends string>(names: Partial<Record<T, string>>, selected: T): string {
  return (Object.entries(names) as [T, string][])
    .map(
      ([value, name]) =>
        `<option value="${value}" ${value === selected ? "selected" : ""}>${esc(name)}</option>`,
    )
    .join("");
}

function orderHelp(order: MergeOrder): string {
  const host = codeHostLabel();
  return `${ORDER_HELP[order]} A base branch with a merge queue${host === null ? "" : ` on ${host}`} always merges through it.`;
}

function mainMovedHelp(choice: MainMoved, upToDate: readonly string[]): string {
  if (choice !== "overlap" || upToDate.length === 0) return MAIN_MOVED_HELP[choice]();
  return `${codeHostLabel() ?? "The code host"} requires branches to be up to date in ${upToDate.join(", ")}, so merges there always update the branch and wait for CI. Turn that rule off to merge without an update.`;
}

function choiceFields(
  scope: string,
  choice: MergeChoice,
  repos: { upToDate: readonly string[] },
): string {
  const order = `${scope}-order`;
  const main = `${scope}-main`;
  return (
    settingsRow(
      {
        label: "Merge order",
        controlId: order,
        hint: `Used by every project. ${orderHelp(choice.order)}`,
      },
      `<select id="${order}" name="${order}" aria-describedby="${order}-hint">${options(ORDERS, choice.order)}</select>`,
    ) +
    settingsRow(
      {
        label: "When main moved before the merge",
        controlId: main,
        hint: "What Paws does if main has moved since Closeout accepted the work.",
      },
      `<select id="${main}" name="${main}" aria-describedby="${main}-hint ${main}-help">${options(MAIN_MOVED, choice.mainMoved)}</select><small class="ds-hint" id="${main}-help">${esc(mainMovedHelp(choice.mainMoved, repos.upToDate))}</small>`,
    )
  );
}

export function fieldProblem(message: string): string {
  const text = message.replace(/^conflictProne\w+\s*/, "");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function tally(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

export function renderMergeSettings(view: View): string {
  if (view.denied) return "";
  if (!view.data)
    return view.error
      ? `<p class="settings-empty" role="alert">${esc(view.error)}</p><button class="btn settings-retry" type="button" data-merge="reload">Try again</button>`
      : '<p class="settings-empty" role="status">Loading merging settings…</p>';
  const data = view.data;
  const repos = { upToDate: data.upToDateRule ?? [] };
  const more = [
    checksSection(data),
    sessionSection(data, view),
    data.hotFiles ||
    data.overlapHold !== undefined ||
    data.conflictProneAfter !== undefined ||
    data.conflictProneDays !== undefined
      ? hotFileSection(data, view)
      : "",
  ].join("\n      ");
  return `<form id="merge-settings-form">
    <fieldset class="settings-merging" ${view.busy ? "disabled" : ""}>
      ${codeHostLabel() === null ? codeHostMissingRow("Paws merges nothing until one runs.") : ""}
      ${settingsSection("Merge order")}${choiceFields("default", data.default, repos)}
      ${data.parallel === undefined ? "" : lanesSection(data, view.queue)}
      ${riskApprovalSection(data)}
      ${more.trim() ? `${settingsSection("More")}\n      ${more}` : ""}
    </fieldset></form>
    <fieldset id="rule-suggestions">${settingsSection("Closeout rules")}${settingsRow(
      {
        label: "Repository",
        controlId: "rule-repository",
        hint: "Suggesting rules from reviews and docs needs background helpers. Start one code task for the rules you select.",
      },
      `<div class="settings-stack"><input id="rule-repository" placeholder="owner/repo" autocomplete="off">
      <div><button type="button" class="btn" data-rules="collect">Suggest rules</button>
      <button type="button" class="btn" data-rules="read">Show saved</button></div>
      <small class="ds-hint" role="status"></small><div data-suggestions></div></div>`,
    )}</fieldset>`;
}

export function mergeSaveBar(view: View): SaveBarState | null {
  if (!view.data) return null;
  const marked = CONFLICT_PRONE_FIELDS.some((rule) => rule.key === view.field);
  return {
    busy: view.busy,
    error:
      view.error && marked
        ? "Merging settings were not saved. Fix the field marked under Conflict-prone files."
        : view.error,
    saved: view.saved ? "Merging settings saved. Items that start from now on use them." : null,
  };
}

const HOT_FILES_SHOWN = 10;

function issueLink(id: string): string {
  return `<a class="mono" href="${esc(routeHref({ view: "issues", id }))}">${esc(id)}</a>`;
}

const MIGRATION_META = /^src\/db\/drizzle[^/]*\/meta\/[^/]+$/;

const CONFLICT_PRONE_FIELDS = [
  {
    key: "conflictProneAfter",
    id: "merge-conflict-prone-after",
    title: "Conflicts before a file holds work",
    unit: "conflicts",
    max: 20,
  },
  {
    key: "conflictProneDays",
    id: "merge-conflict-prone-days",
    title: "Counted over the last",
    unit: "days",
    max: 30,
  },
] as const;

export function conflictProneProblem(
  data: MergeSettingsView,
): { field: string; error: string } | null {
  for (const rule of CONFLICT_PRONE_FIELDS) {
    const value = data[rule.key];
    if (value !== undefined && !(Number.isInteger(value) && value >= 1 && value <= rule.max))
      return { field: rule.key, error: `${rule.key} must be a whole number from 1 to ${rule.max}` };
  }
  return null;
}

function numberRow(field: {
  id: string;
  name: string;
  label: string;
  hint: string;
  unit: string;
  max: number;
  value: number;
  problem?: string | null;
}): string {
  const { id, problem } = field;
  return settingsRow(
    { label: field.label, controlId: id, hint: field.hint },
    `<div class="settings-number"><input id="${id}" name="${field.name}" type="number" inputmode="numeric" min="1" max="${field.max}" step="1" required value="${Number.isFinite(field.value) ? field.value : ""}" aria-describedby="${id}-hint${problem ? ` ${id}-error` : ""}"${problem ? ' aria-invalid="true"' : ""}><span class="settings-unit">${field.unit}</span></div>${problem ? `<div data-design-primitive><p class="settings-field-error" id="${id}-error" role="alert">${esc(problem)}</p></div>` : ""}`,
  );
}

function conflictProneFields(data: MergeSettingsView, view: View): string {
  return CONFLICT_PRONE_FIELDS.map((rule) => {
    const value = data[rule.key];
    if (value === undefined) return "";
    return numberRow({
      id: rule.id,
      name: rule.id,
      label: rule.title,
      hint: `From 1 to ${rule.max}.`,
      unit: rule.unit,
      max: rule.max,
      value,
      problem: view.error && view.field === rule.key ? fieldProblem(view.error) : null,
    });
  }).join("");
}

function hotFileRow(file: HotFile, days: number): string {
  const held = file.held !== false;
  const sentBack = file.items.length ? `, sent back ${file.items.map(issueLink).join(", ")}` : "";
  const notes = [
    ...(held
      ? (file.holds ?? []).map(
          (hold) => `Holding ${issueLink(hold.held)} until ${issueLink(hold.holder)} merges`,
        )
      : ['Not held: the repository lists it in <span class="mono">parallel_files</span>']),
    ...(MIGRATION_META.test(file.path)
      ? ["Migrations made side by side need a manual rebase"]
      : []),
  ];
  return `<li><code>${esc(file.path)}</code><span>${file.conflicts} ${file.conflicts === 1 ? "conflict" : "conflicts"} in ${days} days</span><p>${esc(file.repository)}${sentBack}</p>${notes.map((note) => `<p>${note}</p>`).join("")}</li>`;
}

function hotFileSection(data: MergeSettingsView, view: View): string {
  const after = Number.isFinite(data.conflictProneAfter) ? data.conflictProneAfter! : 2;
  const days = Number.isFinite(data.conflictProneDays) ? data.conflictProneDays! : 7;
  const sorted = [...(data.hotFiles ?? [])].sort(
    (left, right) =>
      Number(Boolean(right.holds?.length)) - Number(Boolean(left.holds?.length)) ||
      right.conflicts - left.conflicts,
  );
  const rows = (list: readonly HotFile[]) =>
    `<ul class="settings-files">${list.map((file) => hotFileRow(file, days)).join("")}</ul>`;
  const rest = sorted.slice(HOT_FILES_SHOWN);
  const files = !data.hotFiles
    ? '<p class="settings-empty">The conflict-prone files could not be listed. Reload to try again.</p>'
    : sorted.length
      ? `<div data-design-primitive>${rows(sorted.slice(0, HOT_FILES_SHOWN))}${rest.length ? `<details class="settings-files-more"><summary>Show all ${sorted.length}</summary>${rows(rest)}</details>` : ""}</div>`
      : `<p class="settings-empty">No file reached ${after} ${after === 1 ? "conflict" : "conflicts"} in the last ${days} days, so nothing is held back.</p>`;
  const hold =
    data.overlapHold === undefined
      ? ""
      : settingsRow(
          { label: "Hold work" },
          settingsChoice({
            kind: "checkbox",
            name: "overlap-hold",
            defaultChecked: data.overlapHold,
            label: "Hold work that changes conflict-prone files",
            "aria-describedby": "merge-overlap-hold-help",
          }) +
            '<small class="ds-hint" id="merge-overlap-hold-help">On, a restart that changes one of these files waits until the other work on it has merged. Off, it does not wait for these files and is rebased if it conflicts.</small>',
        );
  const holding = sorted.filter((file) => file.held !== false && file.holds?.length).length;
  return settingsFold(
    {
      id: "merge-hot-files-group",
      open: CONFLICT_PRONE_FIELDS.some((rule) => view.error && view.field === rule.key),
      label: "Conflict-prone files",
      value: data.hotFiles
        ? `${tally(sorted.length, "file", "files")}${holding ? `, ${holding} holding work` : ""}${data.overlapHold === false ? ", not held" : ""}`
        : data.overlapHold === false
          ? "Not held"
          : "",
    },
    `<div id="merge-hot-files">${hold}${conflictProneFields(data, view)}${settingsRow(
      {
        label: "Files now",
        hint: `These files caused merge conflicts in the last ${days} days. Paws starts only one item at a time that changes them, so the next one doesn't hit the same conflict.`,
      },
      files,
    )}</div>`,
  );
}

function checksSection({ ciFixAttempts, source, sessionDone }: MergeSettingsView): string {
  if (ciFixAttempts === undefined) return "";
  return settingsFold(
    {
      id: "merge-pull-request-checks-group",
      label: "Pull request checks",
      value: `${tally(ciFixAttempts, "CI fix attempt", "CI fix attempts")}${source ? "" : " (default)"}`,
    },
    `<div id="merge-pull-request-checks">${settingsRow(
      {
        label: "CI fix attempts",
        hint:
          "When CI fails on a pull request, Paws sends the failing checks and their links back to the implementing agent. " +
          (sessionDone
            ? "After the last attempt, Paws asks in the issue's session."
            : "After the last attempt, Paws asks what to do in the Paws session."),
      },
      `<div data-design-primitive><span>${ciFixAttempts}</span></div>${source ? `<div data-env-source="ciFixAttempts">${environmentHint(source.variable)}</div>` : ""}<p class="ds-hint"><code>limits.ci_fix_attempts</code> in a repository's <code>.agents/paws.yaml</code> overrides it.</p>`,
    )}</div>`,
  );
}

function sessionSection(data: MergeSettingsView, view: View): string {
  if (!data.sessionDone) return "";
  const choices = {
    pull_request: "When the pull request opens",
    ci_green: "When CI is green",
    settled: "When CI is green and the pull request has been quiet",
  };
  const settled = data.sessionDone === "settled";
  const quiet = data.sessionQuietMinutes ?? 10;
  const radios = Object.entries(choices).map(([value, label]) =>
    settingsChoice({
      kind: "radio",
      name: "session-done",
      value,
      defaultChecked: data.sessionDone === value,
      label,
    }),
  );
  return settingsFold(
    {
      id: "merge-session-group",
      headingId: "merge-session-title",
      open: Boolean(view.error && settled && !validQuiet(quiet)),
      label: "When Paws finishes the issue's session",
      value:
        settled && Number.isFinite(quiet)
          ? `${choices.settled} for ${tally(quiet, "minute", "minutes")}`
          : choices[data.sessionDone],
    },
    `<div id="merge-session">${settingsRow(
      { label: "Finish the session" },
      `<div class="settings-options" role="radiogroup" aria-labelledby="merge-session-title" aria-describedby="merge-session-help">${radios.join("")}</div><small class="ds-hint" id="merge-session-help">The tracker notifies you when the session finishes. Paws keeps fixing review comments and CI either way.</small>`,
    )}${
      settled
        ? numberRow({
            id: "merge-session-quiet",
            name: "session-quiet",
            label: "Quiet for",
            hint: "From 1 to 120.",
            unit: "minutes",
            max: 120,
            value: quiet,
          })
        : ""
    }</div>`,
  );
}

const validQuiet = (minutes: number) => Number.isInteger(minutes) && minutes >= 1 && minutes <= 120;

function riskApprovalSection(data: MergeSettingsView): string {
  const { riskGate: gate, autoApproveHighRisk: auto } = data;
  if (!gate && auto === undefined) return "";
  const on = gate?.on === true;
  const effective = on
    ? `A pull request that changes a high-risk path waits for an approval on its issue page before it joins the merge queue${auto ? ", unless both reviews are clean" : ""}. The person who delegated the issue or the project lead approves each high-risk head.`
    : (gate?.reason ?? (gate ? "The risk gate is off." : undefined));
  const toggle =
    auto === undefined
      ? ""
      : settingsChoice({
          kind: "toggle",
          name: "auto-approve-high-risk",
          defaultChecked: auto,
          disabled: !on,
          label: "Let high-risk changes through when both reviews are clean",
          "aria-describedby": "auto-approve-high-risk-help",
        }) +
        `<small class="ds-hint" id="auto-approve-high-risk-help">Off by default. When on, a high-risk change can merge without a person only when Closeout accepted the exact commit, neither security nor independent review has a P2-or-worse finding, including in pre-existing code, and no rule probe failed. A new commit needs its own reviews. Changes to the risk rules or agent instructions still need a person.${on ? "" : " Turn on the risk gate before changing this setting."}</small>`;
  return `<section id="merge-risk-gate">${settingsSection("High-risk approval")}${settingsRow({ label: "High-risk approval", hint: effective }, toggle)}</section>`;
}

export function mergeSettingsBody(data: MergeSettingsView): MergeSettings {
  return {
    ...(data.autoApproveHighRisk === undefined
      ? {}
      : { autoApproveHighRisk: data.autoApproveHighRisk }),
    default: data.default,
    ...(data.sessionDone ? { sessionDone: data.sessionDone } : {}),
    ...(data.sessionDone === "settled"
      ? { sessionQuietMinutes: data.sessionQuietMinutes ?? 10 }
      : {}),
    ...(data.parallel === undefined ? {} : { parallel: data.parallel }),
    ...(data.overlapHold === undefined ? {} : { overlapHold: data.overlapHold }),
    ...(data.conflictProneAfter === undefined
      ? {}
      : { conflictProneAfter: data.conflictProneAfter }),
    ...(data.conflictProneDays === undefined ? {} : { conflictProneDays: data.conflictProneDays }),
  };
}

export async function mergeSettingsRequest(
  engine: string,
  method: "GET" | "PUT",
  body?: MergeSettings,
  csrf = "",
  fetchImpl: typeof fetch = fetch,
): Promise<MergeSettingsView> {
  const response = await fetchImpl(new URL("/api/settings/merging", engine), {
    method,
    cache: "no-store",
    headers: {
      Accept: "application/json",
      ...(method === "GET" ? {} : { "Content-Type": "application/json", "x-paws-csrf": csrf }),
    },
    ...(method === "GET" ? {} : { body: JSON.stringify(body) }),
  });
  const data = await response.json();
  if (!response.ok)
    throw Object.assign(
      new Error(
        typeof data.error === "string" ? data.error : `Request failed (${response.status}).`,
        { cause: response.status },
      ),
      typeof data.field === "string" ? { field: data.field } : {},
    );
  return data as MergeSettingsView;
}

export async function mergeQueueItems(
  engine: string,
  fetchImpl: typeof fetch = fetch,
): Promise<LaneItem[] | null> {
  try {
    const response = await fetchImpl(new URL(MERGE_QUEUE_API_PATH, engine), {
      cache: "no-store",
      headers: { Accept: "application/json" },
    });
    if (!response.ok) return null;
    const parsed = parseMergeQueueResponse(await response.json());
    if (!parsed.ok) return null;
    const { entries, issues } = parsed.response;
    const issue = (id: string) => issues.find((candidate) => candidate.id === id);
    return entries.map(({ itemId: id, repository }) => ({
      ...{ id, repository, project: issue(id)?.project?.name ?? null },
      owner: issue(id)?.owner ?? null,
    }));
  } catch (error) {
    journalCaught(error, "merge-settings.mergeQueueItems", null);
    return null;
  }
}

export function createMergeSettings(invalidate: () => void): {
  mount(root: HTMLElement | null, engine: string | null): void;
} {
  let root: HTMLElement | null = null;
  let engine: string | null = null;
  let generation = 0;
  let view: View = { data: null, busy: null, error: null, saved: false };
  const lanes = () => {
    if (!root) return;
    const names = laneNames(view.queue ?? []);
    const preview = names.length
      ? contextFacts(names.slice(0, 8).map((name, index) => [String(index + 1), name]))
      : "<p>No active lanes to preview.</p>";
    workspaceContext(
      root,
      contextSection(
        "Lane preview",
        preview + contextLink("View merge queue", { view: "mergeQueue" }),
      ),
    );
  };
  const paint = (preserveEdits = true) => {
    lanes();
    if (!root) return;
    renderMarkup(root, renderMergeSettings(view), { preserveEdits });
    paintSaveBar("merge", mergeSaveBar(view));
  };
  const draft = () => {
    const form = root?.querySelector("form");
    if (!form || !view.data) return;
    const value = (name: string) =>
      form.querySelector<HTMLSelectElement | HTMLInputElement>(`[name="${name}"]`)?.value;
    const read = (scope: string, fallback: MergeChoice): MergeChoice => ({
      order: (value(`${scope}-order`) as MergeOrder | undefined) ?? fallback.order,
      mainMoved: (value(`${scope}-main`) as MainMoved | undefined) ?? fallback.mainMoved,
    });
    const data = view.data;
    data.default = read("default", data.default);
    if (data.sessionDone) {
      data.sessionDone =
        (form.querySelector<HTMLInputElement>('[name="session-done"]:checked')
          ?.value as MergeSettingsView["sessionDone"]) ?? data.sessionDone;
      const quiet = value("session-quiet");
      if (quiet !== undefined) data.sessionQuietMinutes = quiet === "" ? NaN : Number(quiet);
    }
    if (data.parallel !== undefined)
      data.parallel = Number(value("merge-parallel") ?? data.parallel);
    if (data.autoApproveHighRisk !== undefined)
      data.autoApproveHighRisk =
        root!.querySelector<HTMLInputElement>('[name="auto-approve-high-risk"]')?.checked ?? false;
    if (data.overlapHold !== undefined)
      data.overlapHold =
        form.querySelector<HTMLInputElement>('[name="overlap-hold"]')?.checked ?? data.overlapHold;
    for (const rule of CONFLICT_PRONE_FIELDS) {
      const text = value(rule.id)?.trim();
      if (data[rule.key] !== undefined && text !== undefined)
        data[rule.key] = text === "" ? NaN : Number(text);
    }
    view.saved = false;
    view.error = null;
    delete view.field;
  };
  const request = async (busy: string, operation: () => Promise<void>) => {
    const started = generation;
    const previous = view.data;
    view.busy = busy;
    view.error = null;
    delete view.field;
    try {
      paint();
      await operation();
    } catch (error) {
      journalCaught(error, "merge-settings.createMergeSettings.paint", null);
      if (started === generation) {
        view.error = error instanceof Error ? error.message : "Could not update merging settings.";
        const field = (error as { field?: unknown }).field;
        if (typeof field === "string") view.field = field;
      }
    } finally {
      if (started === generation) {
        view.busy = null;
        paint(view.data === previous);
        invalidate();
      }
    }
  };
  const load = () =>
    request("Loading merging settings…", async () => {
      const started = generation;
      try {
        const data = await mergeSettingsRequest(engine!, "GET");
        if (started !== generation) return;
        view = { data, busy: view.busy, error: null, saved: false };
        if (data.parallel !== undefined)
          void mergeQueueItems(engine!).then((queue) => {
            if (started !== generation || !queue) return;
            view.queue = queue;
            lanes();
            const preview = root?.querySelector("#merge-lanes-preview");
            if (preview) preview.textContent = lanePreview(queue);
          });
      } catch (error) {
        if (started === generation && error instanceof Error && error.cause === 403) {
          view.denied = true;
          view.data = null;

          journalCaught(error, "merge-settings.createMergeSettings.mergeSettingsRequest", null);
          return;
        }
        throw error;
      }
    });
  const click = (event: Event) => {
    const rules = (event.target as Element).closest<HTMLButtonElement>("[data-rules]");
    if (rules && engine)
      void requestRules(rules.closest("fieldset")!, engine, rules.dataset.rules!);
    const button = (event.target as Element).closest<HTMLButtonElement>("[data-merge]");
    if (!button || view.busy || !engine) return;
    if (button.dataset.merge === "reload") void load();
  };
  const submit = (event: Event) => {
    event.preventDefault();
    if (view.busy || !view.data || !engine) return;
    draft();
    if (view.data.sessionDone === "settled" && !validQuiet(view.data.sessionQuietMinutes ?? 10)) {
      view.error = "Quiet for must be a whole number of minutes from 1 to 120.";
      paint();
      return;
    }
    const rule = conflictProneProblem(view.data);
    if (rule) {
      view.error = rule.error;
      view.field = rule.field;
      paint();
      return;
    }
    const started = generation;
    const { upToDateRule, riskGate, hotFiles } = view.data;
    void request("Saving merging settings…", async () => {
      const data = await mergeSettingsRequest(
        engine!,
        "PUT",
        mergeSettingsBody(view.data!),
        readCsrfToken(document),
      ).catch(async (error: unknown) => {
        if (error instanceof Error && error.cause === 409) {
          const fresh = await mergeSettingsRequest(engine!, "GET").catch(() => null);
          if (fresh && started === generation) view.data = fresh;
        }
        throw error;
      });
      if (started !== generation) return;
      view.data = {
        ...data,
        ...(upToDateRule ? { upToDateRule } : {}),
        ...(riskGate ? { riskGate } : {}),
        ...(hotFiles ? { hotFiles } : {}),
      };
      view.saved = true;
    });
  };
  const change = (event: Event) => {
    if (view.busy) return;
    const target = event.target as HTMLInputElement | HTMLSelectElement;
    if (!target.name) return;
    if (target.type === "number") return;
    draft();
    paint();
  };
  const reset = (event: Event) => {
    event.preventDefault();
    if (!view.busy && engine) void load();
  };
  return {
    mount(next, nextEngine) {
      if (root === next && engine === nextEngine) return;
      root?.removeEventListener("click", click);
      root?.removeEventListener("submit", submit);
      root?.removeEventListener("change", change);
      root?.removeEventListener("reset", reset);
      if (engine !== nextEngine) {
        generation += 1;
        view = { data: null, busy: null, error: null, saved: false };
      }
      root = next;
      engine = nextEngine;
      if (!root) {
        paintSaveBar("merge", null);
        return;
      }
      root.addEventListener("reset", reset);
      root.addEventListener("click", click);
      root.addEventListener("submit", submit);
      root.addEventListener("change", change);
      if (!engine) {
        view.error = "Connect to your Paws dashboard to edit merging settings.";
        paint();
      } else if (!view.data && !view.busy && !view.denied) void load();
      else paint();
    },
  };
}

type Rule = { id: string; summary: string; sources: { quote: string }[] };
async function requestRules(root: HTMLFieldSetElement, engine: string, action: string) {
  const status = root.querySelector<HTMLElement>('[role="status"]')!;
  const list = root.querySelector<HTMLElement>("[data-suggestions]")!;
  const repository = root.querySelector<HTMLInputElement>("#rule-repository")!.value.trim();
  const keep = [...list.querySelectorAll<HTMLInputElement>("input:checked")].map(
    (box) => box.value,
  );
  root.disabled = true;
  status.textContent = "Loading…";
  try {
    const response = await fetch(new URL("/api/settings/probes/collect", engine), {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-paws-csrf": readCsrfToken(document) },
      body: JSON.stringify({ repository, action, keep, id: list.dataset.id }),
    });
    const { collection, message, error } = await response.json();
    status.textContent = error ?? message;
    if (action === "keep") return;
    list.dataset.id = collection?.id ?? "";
    const rules: Rule[] = collection?.candidates ?? [];
    const choices = rules
      .map((rule) =>
        settingsChoice({
          kind: "checkbox",
          value: rule.id,
          label: rule.summary,
          hint: rule.sources.map((s) => s.quote).join(" · "),
        }),
      )
      .join("");
    renderMarkup(
      list,
      rules.length
        ? `<div class="settings-options">${choices}</div><button class="btn primary" type="button" data-rules="keep">Start selected checks</button>`
        : "",
      { preserveEdits: false },
    );
  } catch (error) {
    journalCaught(error, "merge-settings.rules", null);
    status.textContent = "Could not load rules. Try again.";
  } finally {
    root.disabled = false;
  }
}

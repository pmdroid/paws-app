import { journalCaught } from "../journal";
import { MERGE_QUEUE_API_PATH, parseMergeQueueResponse } from "../contract";
import { renderMarkup } from "./theme";
import type {
  CommentWait,
  HighRiskRepository,
  HotFile,
  IgnoredComments,
  LaneItem,
  MainMoved,
  MergeChoice,
  MergeLaneSplit,
  MergeNoProject,
  MergeOrder,
  MergeSettings,
  MergeSettingsView,
} from "../merge-settings";
import type { AgentSettings } from "../agent-settings";
import { settingsRequest } from "./agent-settings";
import { esc } from "./format";
import { readCsrfToken } from "./csrf";
import { routeHref } from "./route";
import {
  saveBar,
  settingsChoice,
  settingsFold,
  settingsRow,
  settingsSection,
} from "./ui/design-markup";

const CI_FIX_ATTEMPTS_DEFAULT = 3;
const CI_FIX_ATTEMPTS_MAX = 10;

const ORDERS: Record<MergeOrder, string> = {
  queue: "Merge queue: one pull request at a time, in order",
  "ci-green": "Merge each pull request when its CI is green",
  "github-queue": "Add to the GitHub merge queue",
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
  "github-queue": "Only for repositories whose base branch has a GitHub merge queue.",
};
const MAIN_MOVED_HELP: Record<MainMoved, string> = {
  overlap: "Needs GitHub's “Require branches to be up to date” rule off for this repository.",
  green:
    "Main's new commits are not tested with this change before it merges. Needs GitHub's “Require branches to be up to date” rule off.",
  ci: "Closeout does not run again after the branch update.",
  closeout: "A Closeout re-check starts with a fresh retry budget.",
};

type View = {
  data: MergeSettingsView | null;
  busy: string | null;
  error: string | null;
  field?: string;
  saved: boolean;
  denied?: boolean;
  ciFix?: { attempts: number; stored: number } | { error: string };
  queue?: LaneItem[];
};

const LANE_SPLITS: Record<MergeLaneSplit, string> = {
  project: "Linear project",
  person: "Person who delegated the issue",
};
const NO_PROJECT: Record<MergeNoProject, string> = {
  own: "Each issue merges on its own",
  lane: "One lane, like a project",
};
const PARALLEL = [1, 3, 5];

export function laneNames(
  items: readonly LaneItem[],
  lanes: readonly MergeLaneSplit[],
  noProject: MergeNoProject,
): string[] {
  const repositories = new Set(items.map((item) => item.repository));
  const names = items.map((item) => {
    const parts =
      repositories.size > 1 ? [item.repository?.split("/").pop() ?? "No repository"] : [];
    if (item.project === null && noProject === "own") return [...parts, item.id].join(" · ");
    if (lanes.includes("project")) parts.push(item.project ?? "No project");
    if (lanes.includes("person")) parts.push(item.owner ?? "No owner");
    return (parts.length ? parts : [item.repository ?? "No repository"]).join(" · ");
  });
  return [...new Set(names)];
}

function lanePreview(data: MergeSettingsView, queue: readonly LaneItem[] | undefined): string {
  if (!queue) return "";
  const names = laneNames(queue, data.lanes ?? [], data.noProject ?? "own");
  return names.length
    ? `Lanes now: ${names.slice(0, 3).join(", ")}${names.length > 3 ? ` and ${names.length - 3} more` : ""}`
    : "No pull request is in the merge queue now.";
}

function lanesSection(data: MergeSettingsView, queue: readonly LaneItem[] | undefined): string {
  const splits = [
    settingsChoice({
      kind: "checkbox",
      name: "lane-repository",
      label: "Repository",
      defaultChecked: true,
      disabled: true,
      hint: "Always on. Each repository is its own lane.",
    }),
    ...Object.entries(LANE_SPLITS).map(([split, label]) =>
      settingsChoice({
        kind: "checkbox",
        name: `lane-${split}`,
        label,
        defaultChecked: data.lanes?.includes(split as MergeLaneSplit),
      }),
    ),
    `<small class="ds-hint" id="merge-lanes-preview">${esc(lanePreview(data, queue))}</small>`,
  ].join("");
  const radios =
    data.noProject === undefined
      ? ""
      : settingsRow(
          { label: "Issues without a project" },
          `<div role="radiogroup" aria-label="Issues without a project">${Object.entries(NO_PROJECT)
            .map(([value, label]) =>
              settingsChoice({
                kind: "radio",
                name: "lane-no-project",
                value,
                label,
                defaultChecked: data.noProject === value,
              }),
            )
            .join("")}</div>`,
        );
  const parallel = data.parallel ?? 1;
  const counts = [...new Set([...PARALLEL, parallel])].sort((a, b) => a - b);
  return `<section id="merge-lanes">${settingsSection("Merge lanes")}${settingsRow(
    {
      label: "Give each lane its own",
      hint: "Pull requests in one lane merge in order. Lanes don't wait for each other.",
    },
    `<div role="group" aria-label="Give each lane its own">${splits}</div>`,
  )}
    ${radios}
    ${settingsRow(
      {
        label: "Merges at once in a lane",
        controlId: "merge-parallel",
        hint:
          data.parallel === undefined
            ? "This Paws merges one pull request of a lane at a time."
            : "Green pull requests that change none of the same files merge together.",
      },
      `<select id="merge-parallel" name="merge-parallel" aria-describedby="merge-parallel-hint"${data.parallel === undefined ? " disabled" : ""}>${counts.map((count) => `<option value="${count}"${count === parallel ? " selected" : ""}>${count}</option>`).join("")}</select>`,
    )}
    ${settingsRow(
      {
        label: "Check main after a batch",
        hint: "When main's CI fails after a batch, the lane merges one at a time until main is green again.",
      },
      settingsChoice({
        kind: "checkbox",
        name: "merge-batch-check",
        label: "Check main after a batch",
        defaultChecked: true,
        disabled: true,
      }),
    )}
  </section>`;
}

export function ciFixProblem(attempts: number): string | null {
  return Number.isInteger(attempts) && attempts >= 0 && attempts <= CI_FIX_ATTEMPTS_MAX
    ? null
    : `CI fix attempts: enter a whole number from 0 to ${CI_FIX_ATTEMPTS_MAX}.`;
}

function options<T extends string>(names: Partial<Record<T, string>>, selected: T): string {
  return (Object.entries(names) as [T, string][])
    .map(
      ([value, name]) =>
        `<option value="${value}" ${value === selected ? "selected" : ""}>${esc(name)}</option>`,
    )
    .join("");
}

/**
 * The merge orders a level may choose. "Add to the GitHub merge queue" is offered only when a
 * configured repository has one, or when the level already uses it.
 */
function orderNames(
  queues: readonly string[],
  selected: MergeOrder,
): Partial<Record<MergeOrder, string>> {
  if (queues.length > 0 || selected === "github-queue") return ORDERS;
  const { "github-queue": _hidden, ...offered } = ORDERS;
  return offered;
}

function orderHelp(order: MergeOrder, queues: readonly string[]): string {
  if (order !== "github-queue")
    return `${ORDER_HELP[order]} A base branch with a GitHub merge queue always merges through it.`;
  if (queues.length === 0)
    return "No configured repository has a GitHub merge queue, so Paws merges each pull request itself when its CI is green.";
  return `GitHub's merge queue on ${queues.join(", ")}. A repository without one merges each pull request when its CI is green.`;
}

function mainMovedHelp(choice: MainMoved, upToDate: readonly string[]): string {
  if (choice !== "overlap" || upToDate.length === 0) return MAIN_MOVED_HELP[choice];
  return `GitHub requires branches to be up to date in ${upToDate.join(", ")}, so merges there always update the branch and wait for CI. Turn that rule off to merge without an update.`;
}

function choiceFields(
  scope: string,
  choice: MergeChoice,
  repos: { queues: readonly string[]; upToDate: readonly string[] },
): string {
  const order = `${scope}-order`;
  const main = `${scope}-main`;
  return (
    settingsRow(
      {
        label: "Merge order",
        controlId: order,
        hint: `Used by every project. ${orderHelp(choice.order, repos.queues)}`,
      },
      `<select id="${order}" name="${order}" aria-describedby="${order}-hint">${options(orderNames(repos.queues, choice.order), choice.order)}</select>`,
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

/** The globs in a High-risk paths box: one per line, blank lines dropped. */
export function riskGlobs(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "");
}

export function markerLines(text: string): string[] {
  return text.split(/\r?\n/).filter((line) => line.trim() !== "");
}

/** The repository's own `.paws/high-risk-paths`, read-only. */
function riskFile(file: HighRiskRepository["file"], index: number): string {
  const id = `risk-file-${index}`;
  const at =
    file.state === "unavailable" ? "" : `<span class="mono">${esc(file.commit.slice(0, 7))}</span>`;
  const hint =
    file.state === "unavailable"
      ? esc(file.reason)
      : file.state === "missing"
        ? `No file on <span class="mono">origin/main</span> at ${at}. Add one to the repository to mark paths high-risk there.`
        : `Read-only, from <span class="mono">origin/main</span> at ${at}. Change it in the repository.`;
  return `<div class="settings-field"><label for="${id}">.paws/high-risk-paths</label><textarea id="${id}" rows="4" readonly aria-describedby="${id}-help">${file.state === "present" ? esc(file.paths.join("\n")) : ""}</textarea><small class="ds-hint" id="${id}-help">${hint}</small></div>`;
}

function riskSection(repositories: readonly HighRiskRepository[]): string {
  const body = repositories.length
    ? repositories
        .map(
          (entry, index) =>
            `<div class="merge-risk-repository"><h3 class="mono">${esc(entry.repository)}</h3><div class="merge-risk-pair"><div class="settings-field"><label for="risk-${index}">Paws settings</label><textarea id="risk-${index}" name="risk-${index}" rows="4" spellcheck="false" autocapitalize="none" placeholder="src/auth/**" aria-describedby="risk-${index}-help">${esc(entry.paths.join("\n"))}</textarea><small class="ds-hint" id="risk-${index}-help">One glob per line, relative to the repository root.</small></div>${riskFile(entry.file, index)}</div></div>`,
        )
        .join("")
    : '<p class="ds-hint">No repositories yet. Connect one under Integrations.</p>';
  return (
    settingsSection("High-risk paths") +
    settingsRow(
      {
        label: "High-risk paths",
        hint: "Paws always treats .agents/** and .paws/** as high-risk. Globs here and in the repository's .paws/high-risk-paths add paths. The Risk card on each issue shows which lists matched.",
      },
      body,
    )
  );
}

const IGNORED_LISTS = [
  {
    key: "ignoreCommentBots",
    name: "ignore-bots",
    title: "Bot accounts",
    placeholder: "codecov[bot]",
    lines: riskGlobs,
    help: "Ignore every comment from this account. Use markers instead when the account also posts real failures.",
  },
  {
    key: "ignoreCommentMarkers",
    name: "ignore-markers",
    title: "Comment markers",
    placeholder: "<!-- deploy-security-proof -->",
    lines: markerLines,
    help: "A comment that contains this text is ignored, for example <code>&lt;!-- deploy-security-proof --&gt;</code>.",
  },
] as const;

export function fieldProblem(message: string): string {
  const text = message.replace(
    /^(?:ignoredComments\.\d+\.\w+(?:\.(\d+))?|conflictProne\w+)\s*/,
    (_, line) => (line === undefined ? "" : `Line ${Number(line) + 1} `),
  );
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function ignoredSection(repositories: readonly IgnoredComments[], view: View): string {
  const body = repositories.length
    ? repositories
        .map((entry, index) => {
          const fields = IGNORED_LISTS.map((list) => {
            const id = `${list.name}-${index}`;
            const problem =
              view.error && view.field === `ignoredComments.${index}.${list.key}`
                ? fieldProblem(view.error)
                : null;
            return settingsRow(
              { label: list.title, controlId: id },
              `<textarea id="${id}" name="${id}" rows="4" spellcheck="false" autocapitalize="none" placeholder="${esc(list.placeholder)}" aria-describedby="${id}-help${problem ? ` ${id}-error` : ""}"${problem ? ' aria-invalid="true"' : ""}>${esc(entry[list.key].join("\n"))}</textarea><small class="ds-hint" id="${id}-help">${list.help}</small>${problem ? `<small class="err" id="${id}-error" role="alert">${esc(problem)}</small>` : ""}`,
            );
          }).join("");
          return `<section class="merge-fold-repository"><h4 class="mono">${esc(entry.repository)}</h4>${fields}</section>`;
        })
        .join("")
    : '<p class="sub">No repositories yet. Connect one under Integrations.</p>';
  const bots = repositories.reduce((sum, entry) => sum + entry.ignoreCommentBots.length, 0);
  const markers = repositories.reduce((sum, entry) => sum + entry.ignoreCommentMarkers.length, 0);
  return group(
    "merge-ignored-comments",
    "Ignored PR comments",
    bots + markers
      ? [tally(bots, "bot account", "bot accounts"), tally(markers, "marker", "markers")]
          .filter((part) => !part.startsWith("0 "))
          .join(", ")
      : "None",
    Boolean(view.error && view.field?.startsWith("ignoredComments.")),
    `<section class="merge-fold-body" id="merge-ignored-comments"><p class="ds-hint">Comments that only report status, so they never send the pull request back to the agent. One entry per line. Applies to the next comment.</p>${body}</section>`,
  );
}

function repositoryProjectSection(data: MergeSettingsView): string {
  if (!data.repositories && !data.projects) return "";
  const list = (name: string, label: string, values: string[]) =>
    settingsRow(
      { label, controlId: name },
      `<textarea id="${name}" name="${name}" rows="3" spellcheck="false">${esc(values.join("\n"))}</textarea>`,
    );
  const repositories = Object.entries(data.repositories ?? {})
    .map(
      ([name, value], i) =>
        `<div class="merge-fold-repository"><h4 class="mono">${esc(name)}</h4>${list(`repo-packages-${i}`, "Package roots, one per line", value.packages ?? [])}${list(`repo-apps-${i}`, "Review GitHub App slugs, one per line", value.reviewApps ?? [])}${settingsRow({ label: "Suggested findings", controlId: `repo-findings-${i}` }, `<select id="repo-findings-${i}" name="repo-findings-${i}">${options({ default: "Default: include on the next turn", on: "Include on the next turn", off: "Off" }, value.suggestedFindings === undefined ? "default" : value.suggestedFindings ? "on" : "off")}</select>`)}</div>`,
    )
    .join("");
  const projects = Object.entries(data.projects ?? {})
    .map(([id, value], i) =>
      settingsRow(
        { label: id, controlId: `project-lane-${i}` },
        `<select id="project-lane-${i}" name="project-lane-${i}">${options({ default: "Use workspace lane settings", project: "Own project lane", repository: "Repository lane" }, value.lane ?? "default")}</select>`,
      ),
    )
    .join("");
  const add = (kind: string, label: string) =>
    `<details id="merge-add-${kind}"><summary class="btn">Add ${kind}</summary>${settingsRow({ label, controlId: `new-${kind}` }, `<input id="new-${kind}" name="new-${kind}"><button class="btn" type="button" data-merge="add-${kind}">Add ${kind}</button>`)}</details>`;
  const counts = [
    tally(Object.keys(data.repositories ?? {}).length, "repository", "repositories"),
    tally(Object.keys(data.projects ?? {}).length, "project", "projects"),
  ].filter((part) => !part.startsWith("0 "));
  return group(
    "merge-repositories-projects",
    "Repositories and projects",
    counts.join(", ") || "No overrides",
    false,
    `<section class="merge-fold-body" id="merge-repositories-projects"><p class="ds-hint">Package roots such as apps/* identify related changes. Review apps must approve before merging. Project overrides choose which lane a project uses.</p>${repositories}${data.repositories ? add("repository", "Repository, owner/repo") : ""}${projects}${data.projects ? add("project", "Linear project ID") : ""}</section>`,
  );
}

function tally(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

function group(
  id: string,
  title: string,
  summary: string,
  open: boolean,
  body: string,
  headingId?: string,
): string {
  return settingsFold({ id: `${id}-group`, open, headingId, label: title, value: summary }, body);
}

export function renderMergeSettings(view: View): string {
  if (view.denied) return "";
  if (!view.data)
    return `<div class="settings-message" role="${view.error ? "alert" : "status"}">${esc(view.error ?? "Loading merging settings…")}</div>${view.error ? '<button class="btn" type="button" data-merge="reload">Try again</button>' : ""}`;
  const data = view.data;
  const repos = { queues: data.githubQueue?.repositories ?? [], upToDate: data.upToDateRule ?? [] };
  return `${data.githubQueueError ? `<p class="settings-message" role="status">${esc(data.githubQueueError)}</p>` : ""}<form id="merge-settings-form">
    <fieldset class="merge-fields" ${view.busy ? "disabled" : ""}>
      ${settingsSection("Merge order")}${choiceFields("default", data.default, repos)}
      ${data.lanes ? lanesSection(data, view.queue) : ""}
      ${riskApprovalSection(data)}
      ${data.highRiskRepositories ? riskSection(data.highRiskRepositories) : ""}
      ${settingsSection("More")}
      ${repositoryProjectSection(data)}
      ${data.commentWait ? commentWaitSection(data.commentWait) : ""}
      ${checksSection(view.ciFix)}
      ${sessionSection(data, view)}
      ${data.ignoredComments ? ignoredSection(data.ignoredComments, view) : ""}
      ${data.hotFiles || data.overlapHold !== undefined || data.conflictProneAfter !== undefined || data.conflictProneDays !== undefined ? hotFileSection(data, view) : ""}

    </fieldset></form>`;
}

function mergeFeedback(view: View): string {
  return view.error
    ? `<p class="merge-error" role="alert">${esc(view.field?.startsWith("ignoredComments.") ? "Merging settings were not saved. Fix the field marked under Ignored PR comments." : view.field && CONFLICT_PRONE_FIELDS.some((rule) => rule.key === view.field) ? "Merging settings were not saved. Fix the field marked under Conflict-prone files." : view.error)}</p>`
    : view.saved
      ? '<p role="status">Merging settings saved. Items that start from now on use them.</p>'
      : "";
}

export function renderMergeChrome(view: View): string {
  if (!view.data) return "";
  const feedback = mergeFeedback(view);
  const disabled = view.busy ? " disabled" : "";
  return saveBar(
    `<button class="btn primary" id="merge-save" type="submit" form="merge-settings-form"${disabled}>Save</button><button class="btn" data-variant="ghost" id="merge-discard" type="reset" form="merge-settings-form"${disabled}>Discard changes</button><div id="merge-feedback">${view.busy ? `<p role="status">${esc(view.busy)}</p>` : feedback}</div>`,
  );
}

const HOT_FILES_SHOWN = 10;

function issueLink(id: string): string {
  return `<a class="lin-id" href="${esc(routeHref({ view: "issues", id }))}">${esc(id)}</a>`;
}

const MIGRATION_META = /^src\/db\/drizzle[^/]*\/meta\/[^/]+$/;

const CONFLICT_PRONE_FIELDS = [
  {
    key: "conflictProneAfter",
    id: "merge-conflict-prone-after",
    title: "Conflicts before a file holds work",
    max: 20,
    fallback: 2,
  },
  {
    key: "conflictProneDays",
    id: "merge-conflict-prone-days",
    title: "Counted over the last (days)",
    max: 30,
    fallback: 7,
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

function conflictProneFields(data: MergeSettingsView, view: View): string {
  return CONFLICT_PRONE_FIELDS.map((rule) => {
    const value = data[rule.key];
    if (value === undefined) return "";
    const problem = view.error && view.field === rule.key ? fieldProblem(view.error) : null;
    return settingsRow(
      { label: rule.title, controlId: rule.id },
      `<input id="${rule.id}" name="${rule.id}" type="number" inputmode="numeric" min="1" max="${rule.max}" step="1" required value="${Number.isFinite(value) ? value : ""}" aria-describedby="${rule.id}-help${problem ? ` ${rule.id}-error` : ""}"${problem ? ' aria-invalid="true"' : ""}><small class="ds-hint" id="${rule.id}-help">From 1 to ${rule.max}.</small>${problem ? `<small class="err" id="${rule.id}-error" role="alert">${esc(problem)}</small>` : ""}`,
    );
  }).join("");
}

function hotFileRow(file: HotFile, editable: boolean, days: number): string {
  const held = file.held !== false;
  const holds = held
    ? (file.holds ?? [])
        .map(
          (hold) => `<p>Holding ${issueLink(hold.held)} until ${issueLink(hold.holder)} merges</p>`,
        )
        .join("")
    : "";
  const toggle =
    settingsChoice({
      kind: "checkbox",
      name: "hot-hold",
      label: "Hold work that changes this file",
      ...{ "data-repository": file.repository, "data-path": file.path },
      defaultChecked: held,
      disabled: !editable,
    }) +
    (held ? "" : '<span class="ds-hint">Not held</span>') +
    (MIGRATION_META.test(file.path)
      ? '<p class="ds-hint">Migrations made side by side need a manual rebase</p>'
      : "");
  return `<li class="hot-file${held ? "" : " opacity-60"}"><code>${esc(file.path)}</code><span class="sub">${esc(file.repository)} · ${file.conflicts} ${file.conflicts === 1 ? "conflict" : "conflicts"} in ${days} days</span><span class="row wrap">${file.items.map(issueLink).join("")}</span>${toggle}${holds}</li>`;
}

function hotFileSection(data: MergeSettingsView, view: View): string {
  const after = Number.isFinite(data.conflictProneAfter) ? data.conflictProneAfter! : 2;
  const days = Number.isFinite(data.conflictProneDays) ? data.conflictProneDays! : 7;
  const editable = data.parallelFiles !== undefined && data.overlapHold !== false;
  const sorted = [...(data.hotFiles ?? [])].sort(
    (left, right) =>
      Number(Boolean(right.holds?.length)) - Number(Boolean(left.holds?.length)) ||
      right.conflicts - left.conflicts,
  );
  const rows = (list: readonly HotFile[]) =>
    `<ul class="risk-file">${list.map((file) => hotFileRow(file, editable, days)).join("")}</ul>`;
  const rest = sorted.slice(HOT_FILES_SHOWN);
  const body = !data.hotFiles
    ? '<p class="sub">The conflict-prone files could not be listed. Reload to try again.</p>'
    : sorted.length
      ? `${rows(sorted.slice(0, HOT_FILES_SHOWN))}${rest.length ? `<details id="merge-hot-files-all"><summary>Show all ${sorted.length}</summary>${rows(rest)}</details>` : ""}`
      : `<p class="sub">No file reached ${after} ${after === 1 ? "conflict" : "conflicts"} in the last ${days} days, so nothing is held back.</p>`;
  const hold =
    data.overlapHold === undefined
      ? ""
      : settingsRow(
          {
            label: "Overlap hold",
            controlId: "merge-overlap-hold",
            hint: "On, a restart that changes one of these files waits until the other work on it has merged. Off, it does not wait for these files and is rebased if it conflicts.",
          },
          settingsChoice({
            kind: "checkbox",
            id: "merge-overlap-hold",
            name: "overlap-hold",
            "aria-describedby": "merge-overlap-hold-hint",
            label: "Hold work that changes conflict-prone files",
            defaultChecked: data.overlapHold,
          }),
        );
  const holding = sorted.filter((file) => file.held !== false && file.holds?.length).length;
  return group(
    "merge-hot-files",
    "Conflict-prone files",
    data.hotFiles
      ? `${tally(sorted.length, "file", "files")}${holding ? `, ${holding} holding work` : ""}${data.overlapHold === false ? ", not held" : ""}`
      : data.overlapHold === false
        ? "Not held"
        : "",
    CONFLICT_PRONE_FIELDS.some((rule) => view.error && view.field === rule.key),
    `<section class="merge-fold-body" id="merge-hot-files"><p class="ds-hint">These files caused merge conflicts in the last ${days} days. Paws starts only one item at a time that changes them, so the next one doesn't hit the same conflict.</p>${hold}${conflictProneFields(data, view)}${settingsRow({ label: "Files" }, body)}</section>`,
  );
}

function commentWaitSection(wait: CommentWait): string {
  const field = (name: string, id: string, title: string, value: number, help: string) =>
    settingsRow(
      { label: title, controlId: id, hint: help },
      `<input id="${id}" name="${name}" type="number" inputmode="numeric" min="0" max="3600" step="1" value="${value}" aria-describedby="${id}-hint">`,
    );
  return group(
    "merge-comment-wait",
    "Pull request comments",
    `Quiet ${wait.quietSeconds} s, at most ${wait.maxWaitSeconds} s`,
    false,
    `<section class="merge-fold-body" id="merge-comment-wait"><p class="ds-hint">How long Paws collects review comments, changes-requested reviews and bot reviews on a pull request before it sends them to the agent in one fix round. Applies to the next comment.</p>${field(
      "comment-quiet",
      "merge-comment-quiet",
      "Quiet time (seconds)",
      wait.quietSeconds,
      "Wait this long after the latest comment or review.",
    )}${field(
      "comment-max",
      "merge-comment-max",
      "Longest wait (seconds)",
      wait.maxWaitSeconds,
      "Send them anyway this long after the first one, even while comments keep coming.",
    )}</section>`,
  );
}

function checksSection(ciFix: View["ciFix"]): string {
  if (!ciFix) return "";
  const hint =
    "When CI fails on a pull request, Paws sends the failing checks and their links back to the implementing agent. After the last attempt, Paws asks in the issue's Linear session.";
  if ("error" in ciFix)
    return group(
      "merge-pull-request-checks",
      "Pull request checks",
      "Couldn't load",
      false,
      `<section class="merge-fold-body" id="merge-pull-request-checks">${settingsRow({ label: "CI fix attempts", hint }, `<p role="status">${esc(ciFix.error)}</p>`)}</section>`,
    );
  const { attempts } = ciFix;
  const problem = ciFixProblem(attempts);
  return group(
    "merge-pull-request-checks",
    "Pull request checks",
    problem
      ? ""
      : `${tally(attempts, "CI fix attempt", "CI fix attempts")}${attempts === CI_FIX_ATTEMPTS_DEFAULT ? " (default)" : ""}`,
    Boolean(problem),
    `<section class="merge-fold-body" id="merge-pull-request-checks">${settingsRow(
      { label: "CI fix attempts", controlId: "merge-ci-fix-attempts", hint },
      `<input id="merge-ci-fix-attempts" name="merge-ci-fix-attempts" type="number" inputmode="numeric" min="0" max="${CI_FIX_ATTEMPTS_MAX}" step="1" required value="${Number.isFinite(attempts) ? attempts : ""}" aria-describedby="merge-ci-fix-attempts-hint merge-ci-fix-attempts-help${problem ? " merge-ci-fix-attempts-error" : ""}"${problem ? ' aria-invalid="true"' : ""}>
      <p class="sub" id="merge-ci-fix-attempts-help">From 0 to ${CI_FIX_ATTEMPTS_MAX}. With 0, Paws asks in Linear on the first failure.</p>${problem ? `<small class="err" id="merge-ci-fix-attempts-error" role="alert">${esc(problem)}</small>` : ""}`,
    )}</section>`,
  );
}

function sessionSection(data: MergeSettingsView, view: View): string {
  if (!data.sessionDone) return "";
  const choices = {
    pull_request: "When the pull request opens",
    ci_green: "When CI is green",
    settled: "When CI is green and the pull request has been quiet",
  };
  const quiet = data.sessionQuietMinutes ?? 10;
  return group(
    "merge-session",
    "When Paws finishes the Linear session",
    data.sessionDone === "settled" && Number.isFinite(quiet)
      ? `${choices.settled} for ${tally(quiet, "minute", "minutes")}`
      : choices[data.sessionDone],
    Boolean(
      view.error &&
      data.sessionDone === "settled" &&
      !(Number.isInteger(quiet) && quiet >= 1 && quiet <= 120),
    ),
    `<section class="merge-fold-body" id="merge-session">${settingsRow(
      {
        label: "Finish the Linear session",
        hint: "Linear notifies you when the session finishes. Paws keeps fixing review comments and CI either way.",
      },
      `<div role="radiogroup" aria-labelledby="merge-session-title">${Object.entries(choices)
        .map(([value, label]) =>
          settingsChoice({
            kind: "radio",
            name: "session-done",
            value,
            label,
            defaultChecked: data.sessionDone === value,
          }),
        )
        .join("")}</div>`,
    )}${
      data.sessionDone === "settled"
        ? settingsRow(
            {
              label: "Quiet for, minutes",
              controlId: "merge-session-quiet",
            },
            `<input id="merge-session-quiet" name="session-quiet" type="number" inputmode="numeric" min="1" max="120" step="1" required value="${data.sessionQuietMinutes ?? 10}">`,
          )
        : ""
    }</section>`,
    "merge-session-title",
  );
}

function storedCiFix(settings: AgentSettings): number {
  return settings.merge?.ciFixAttempts ?? CI_FIX_ATTEMPTS_DEFAULT;
}

function riskApprovalSection(data: MergeSettingsView): string {
  const { riskGate: gate, autoApproveHighRisk: auto } = data;
  if (!gate && auto === undefined) return "";
  const on = gate?.on === true;
  const effective = on
    ? `A pull request that changes a high-risk path waits for an approval on its issue page in Paws before it joins the merge queue${auto ? ", unless both reviews are clean" : ""}. The person who delegated the issue or the project lead approves each high-risk head.`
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

/**
 * The saved body: the page's settings without the Linear choices. High-risk paths go along only
 * when the page listed them, so an engine that does not list them keeps its own.
 */
export function mergeSettingsBody(data: MergeSettingsView): MergeSettings {
  return {
    ...(data.autoApproveHighRisk === undefined
      ? {}
      : { autoApproveHighRisk: data.autoApproveHighRisk }),
    default: data.default,
    ...(data.repositories ? { repositories: data.repositories } : {}),
    ...(data.projects ? { projects: data.projects } : {}),
    ...(data.sessionDone ? { sessionDone: data.sessionDone } : {}),
    ...(data.sessionDone === "settled"
      ? { sessionQuietMinutes: data.sessionQuietMinutes ?? 10 }
      : {}),
    ...(data.lanes ? { lanes: data.lanes } : {}),
    ...(data.noProject ? { noProject: data.noProject } : {}),
    ...(data.parallel === undefined ? {} : { parallel: data.parallel }),
    ...(data.commentWait ? { commentWait: data.commentWait } : {}),
    ...(data.highRiskRepositories
      ? {
          highRiskPaths: data.highRiskRepositories.map((entry) => ({
            repository: entry.repository,
            paths: entry.paths,
          })),
        }
      : {}),
    ...(data.ignoredComments ? { ignoredComments: data.ignoredComments } : {}),
    ...(data.parallelFiles ? { parallelFiles: data.parallelFiles } : {}),
    ...(data.overlapHold === undefined ? {} : { overlapHold: data.overlapHold }),
    ...(data.conflictProneAfter === undefined
      ? {}
      : { conflictProneAfter: data.conflictProneAfter }),
    ...(data.conflictProneDays === undefined ? {} : { conflictProneDays: data.conflictProneDays }),
  };
}

function parallelToggle(
  lists: readonly { repository: string; paths: string[] }[],
  repository: string,
  path: string,
  parallel: boolean,
): { repository: string; paths: string[] }[] {
  const key = repository.toLowerCase();
  const current = lists.find((entry) => entry.repository.toLowerCase() === key);
  const rest = (current?.paths ?? []).filter((entry) => entry !== path);
  const paths = parallel ? [...rest, path] : rest;
  return [
    ...lists.filter((entry) => entry.repository.toLowerCase() !== key),
    ...(paths.length ? [{ repository: current?.repository ?? repository, paths }] : []),
  ];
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
  const paint = (preserveEdits = true) => {
    if (!root) return;
    renderMarkup(root, renderMergeSettings(view), { preserveEdits });
    const chrome = document.querySelector("#page-chrome");
    if (chrome) renderMarkup(chrome, renderMergeChrome(view));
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
    for (const [i, [name, entry]] of Object.entries(data.repositories ?? {}).entries()) {
      const lines = (key: string, fallback: string[] | undefined) => {
        const text = form.querySelector<HTMLTextAreaElement>(`[name="${key}-${i}"]`)?.value;
        return text === undefined ? fallback : riskGlobs(text);
      };
      const findings = value(`repo-findings-${i}`);
      data.repositories![name] = {
        packages: lines("repo-packages", entry.packages),
        reviewApps: lines("repo-apps", entry.reviewApps),
        ...(findings === "default" ? {} : { suggestedFindings: findings === "on" }),
      };
    }
    for (const [i, id] of Object.keys(data.projects ?? {}).entries()) {
      const lane = value(`project-lane-${i}`);
      data.projects![id] = lane === "project" || lane === "repository" ? { lane } : {};
    }
    data.default = read("default", data.default);
    if (data.sessionDone) {
      data.sessionDone =
        (form.querySelector<HTMLInputElement>('[name="session-done"]:checked')
          ?.value as MergeSettingsView["sessionDone"]) ?? data.sessionDone;
      const quiet = value("session-quiet");
      if (quiet !== undefined) data.sessionQuietMinutes = quiet === "" ? NaN : Number(quiet);
    }
    if (data.lanes)
      data.lanes = (Object.keys(LANE_SPLITS) as MergeLaneSplit[]).filter(
        (split) => form.querySelector<HTMLInputElement>(`[name="lane-${split}"]`)?.checked,
      );
    if (data.noProject)
      data.noProject = form.querySelector<HTMLInputElement>(
        '[name="lane-no-project"][value="lane"]',
      )?.checked
        ? "lane"
        : "own";
    if (data.parallel !== undefined)
      data.parallel = Number(value("merge-parallel") ?? data.parallel);
    if (data.autoApproveHighRisk !== undefined)
      data.autoApproveHighRisk =
        root!.querySelector<HTMLInputElement>('[name="auto-approve-high-risk"]')?.checked ?? false;
    if (data.commentWait) {
      const seconds = (name: string, fallback: number) => {
        const text = value(name)?.trim();
        return text === undefined || text === "" ? fallback : Number(text);
      };
      data.commentWait = {
        quietSeconds: seconds("comment-quiet", data.commentWait.quietSeconds),
        maxWaitSeconds: seconds("comment-max", data.commentWait.maxWaitSeconds),
      };
    }
    data.highRiskRepositories = data.highRiskRepositories?.map((entry, index) => {
      const text = form.querySelector<HTMLTextAreaElement>(`[name="risk-${index}"]`)?.value;
      return text === undefined ? entry : { ...entry, paths: riskGlobs(text) };
    });
    data.ignoredComments = data.ignoredComments?.map((entry, index) => {
      const next = { ...entry };
      for (const list of IGNORED_LISTS) {
        const text = form.querySelector<HTMLTextAreaElement>(
          `[name="${list.name}-${index}"]`,
        )?.value;
        if (text !== undefined) next[list.key] = list.lines(text);
      }
      return next;
    });
    for (const box of form.querySelectorAll<HTMLInputElement>('[name="hot-hold"]')) {
      const { repository = "", path = "" } = box.dataset;
      data.parallelFiles = parallelToggle(data.parallelFiles ?? [], repository, path, !box.checked);
      data.hotFiles = data.hotFiles?.map((file) =>
        file.repository === repository && file.path === path
          ? { ...file, held: box.checked }
          : file,
      );
    }
    if (data.overlapHold !== undefined)
      data.overlapHold =
        form.querySelector<HTMLInputElement>('[name="overlap-hold"]')?.checked ?? data.overlapHold;
    for (const rule of CONFLICT_PRONE_FIELDS) {
      const text = value(rule.id)?.trim();
      if (data[rule.key] !== undefined && text !== undefined)
        data[rule.key] = text === "" ? NaN : Number(text);
    }
    if (view.ciFix && "attempts" in view.ciFix) {
      const text = value("merge-ci-fix-attempts")?.trim();
      if (text !== undefined) view.ciFix.attempts = text === "" ? NaN : Number(text);
    }
    view.saved = false;
    view.error = null;
    delete view.field;
  };
  const request = async (busy: string, operation: () => Promise<void>, discardEdits = false) => {
    const started = generation;
    let completed = false;
    view.busy = busy;
    view.error = null;
    delete view.field;
    try {
      paint();
      await operation();
      completed = true;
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
        paint(!discardEdits || !completed);
        invalidate();
      }
    }
  };
  const load = () =>
    request(
      "Loading merging settings…",
      async () => {
        const started = generation;
        try {
          const [data, ciFix] = await Promise.all([
            mergeSettingsRequest(engine!, "GET"),
            settingsRequest<AgentSettings>(engine!, "GET").then(
              (settings): View["ciFix"] => {
                const stored = storedCiFix(settings);
                return { attempts: stored, stored };
              },
              (error: unknown): View["ciFix"] => {
                journalCaught(error, "merge-settings.createMergeSettings.settingsRequest", null);
                return { error: "CI fix attempts could not be loaded. Reload to try again." };
              },
            ),
          ]);
          if (started !== generation) return;
          view = { data, busy: view.busy, error: null, saved: false, ciFix };
          if (data.lanes)
            void mergeQueueItems(engine!).then((queue) => {
              if (started !== generation || !queue) return;
              view.queue = queue;
              const preview = root?.querySelector("#merge-lanes-preview");
              if (preview && view.data) preview.textContent = lanePreview(view.data, queue);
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
      },
      true,
    );
  const click = (event: Event) => {
    const button = (event.target as Element).closest<HTMLButtonElement>("[data-merge]");
    if (!button || view.busy || !engine) return;
    if (button.dataset.merge?.startsWith("add-")) {
      draft();
      const kind = button.dataset.merge.slice(4);
      const name = root?.querySelector<HTMLInputElement>(`#new-${kind}`)?.value.trim() ?? "";
      const valid =
        kind === "repository"
          ? /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(name)
          : /^[A-Za-z0-9][A-Za-z0-9-]{0,99}$/.test(name);
      const entries = kind === "repository" ? view.data?.repositories : view.data?.projects;
      if (!valid)
        view.error =
          kind === "repository"
            ? "Enter a repository as owner/repo."
            : "Enter a Linear project ID.";
      else if (
        entries &&
        Object.keys(entries).some((key) => key.toLowerCase() === name.toLowerCase())
      )
        view.error = "This entry already exists.";
      else if (entries) {
        entries[name] = {};
        root?.querySelector(`#merge-add-${kind}`)?.removeAttribute("open");
        const input = root?.querySelector<HTMLInputElement>(`#new-${kind}`);
        if (input) input.value = "";
      }
      paint();
    }
    if (button.dataset.merge === "reload") void load();
  };
  const submit = (event: Event) => {
    event.preventDefault();
    if (view.busy || !view.data || !engine) return;
    draft();
    const ciFix = view.ciFix && "attempts" in view.ciFix ? view.ciFix : null;
    const problem = ciFix ? ciFixProblem(ciFix.attempts) : null;
    if (problem) {
      view.error = problem;
      paint();
      return;
    }
    if (
      view.data.sessionDone === "settled" &&
      (!Number.isInteger(view.data.sessionQuietMinutes ?? 10) ||
        (view.data.sessionQuietMinutes ?? 10) < 1 ||
        (view.data.sessionQuietMinutes ?? 10) > 120)
    ) {
      view.error = "Quiet for, minutes must be a whole number from 1 to 120.";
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
    const { githubQueue, githubQueueError, upToDateRule, riskGate, hotFiles } = view.data;
    void request("Saving merging settings…", async () => {
      if (ciFix && ciFix.attempts !== ciFix.stored) {
        const agents = await settingsRequest<AgentSettings>(engine!, "GET");
        const saved = await settingsRequest<AgentSettings>(
          engine!,
          "PUT",
          { ...agents, merge: { ciFixAttempts: ciFix.attempts } },
          readCsrfToken(document),
        );
        if (started !== generation) return;
        const stored = storedCiFix(saved);
        view.ciFix = { attempts: stored, stored };
      }
      const data = await mergeSettingsRequest(
        engine!,
        "PUT",
        mergeSettingsBody(view.data!),
        readCsrfToken(document),
      );
      if (started !== generation) return;
      view.data = {
        ...data,
        ...(githubQueue === undefined ? {} : { githubQueue }),
        ...(githubQueueError ? { githubQueueError } : {}),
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
    // Numeric fields commit on blur. Repainting here would swallow the click that blurred them.
    if (target.type === "number") return;
    if (/^(repo|new|risk|ignore-bots|ignore-markers)-/.test(target.name)) return;
    draft();
    paint();
  };
  const reset = (event: Event) => {
    event.preventDefault();
    if (!view.busy && engine) void load();
  };
  const shortcut = (event: KeyboardEvent) => {
    const form = root?.querySelector("form");
    if (
      !form?.isConnected ||
      event.defaultPrevented ||
      event.isComposing ||
      document.querySelector('dialog[open], [role="dialog"]')
    )
      return;
    if (
      event.key.toLowerCase() === "s" &&
      (event.metaKey || event.ctrlKey) &&
      !event.altKey &&
      !event.shiftKey
    ) {
      event.preventDefault();
      if (!view.busy && !event.repeat) form.requestSubmit();
    } else if (
      event.key === "Escape" &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.altKey &&
      !event.shiftKey &&
      !event.repeat
    ) {
      event.preventDefault();
      form.reset();
    }
  };
  return {
    mount(next, nextEngine) {
      if (root === next && engine === nextEngine) return;
      root?.removeEventListener("click", click);
      root?.removeEventListener("submit", submit);
      root?.removeEventListener("change", change);
      root?.removeEventListener("reset", reset);
      document.removeEventListener("keydown", shortcut);
      if (engine !== nextEngine) {
        generation += 1;
        view = { data: null, busy: null, error: null, saved: false };
      }
      root = next;
      engine = nextEngine;
      if (!root) {
        const chrome = document.querySelector("#page-chrome");
        if (chrome?.querySelector('[form="merge-settings-form"]')) renderMarkup(chrome, "");
        return;
      }
      document.addEventListener("keydown", shortcut);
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

import type {
  ItemState,
  MergeQueueIssue,
  MergeQueueResponse,
  MergeWaitReason,
  StatusMergeEntry,
  StatusMergeOutcome,
  StatusMergeSettings,
  StatusMergeStep,
  StepState,
} from "../contract";
import { ago, esc, safeHref } from "./format";
import { ciWaitLine } from "./closeout-activity";
import { phaseLine, phaseTimeHtml } from "./current-phase";
import { ciMinutes } from "./github-ci";
import { filterField, filterTab, keyboardFooter, statusGlyph, toolbar } from "./ui/design-markup";
import { renderPushOutages } from "./push-outage";
import { routeHref } from "./route";

const SHORTCUTS = [
  ["j k", "move"],
  ["↵", "expand"],
  ["o", "open PR"],
  ["r", "refresh"],
  ["g i", "issues"],
  ["?", "all shortcuts"],
] as const;

export type LaneFilter = "all" | "mine";

export interface MergeLanes {
  filter: LaneFilter;
  userId: string | null;
  query?: string;
  /** The row the keys act on. The first one shown until a person moves. */
  selected?: string | null;
  /** The rows a person opened or closed. The first waiting row is open until they close it. */
  opened?: ReadonlyMap<string, boolean>;
}

type Rows = { queue: MergeQueueResponse; selected: string | null; open(itemId: string): boolean };

/** Every task Closeout accepted that waits to merge, one section per lane: project, person, repository. */
export function renderMergeQueue(
  queue: MergeQueueResponse,
  lanes: MergeLanes = { filter: "all", userId: null },
): string {
  const mine = lanes.userId !== null && lanes.filter === "mine";
  const query = (lanes.query ?? "").trim();
  const every = groups(queue);
  const own = every.filter((group) => group.ownerId === lanes.userId);
  const inLanes = mine ? own : every;
  const shown = inLanes.flatMap((group) => matching(queue, group, query));
  const waiting = shown.filter((group) => group.waiting.length || group.named);
  const history = shown
    .flatMap((group) => group.history)
    .sort((left, right) => right.at.localeCompare(left.at));
  const back = history.filter((entry) => entry.outcome === "back_with_agent");
  const merged = history.filter((entry) => entry.outcome === "merged");
  const ids = [...waiting.flatMap((group) => group.waiting), ...back, ...merged].map(
    (entry) => entry.itemId,
  );
  const first = waiting.find((group) => group.waiting.length)?.waiting[0]?.itemId;
  const rows: Rows = {
    queue,
    selected: ids.find((id) => id === lanes.selected) ?? ids[0] ?? null,
    open: (itemId) => lanes.opened?.get(itemId) ?? itemId === first,
  };

  const tab = (value: LaneFilter, label: string, list: Group[]) =>
    filterTab({
      label,
      count: list.filter((group) => group.waiting.length).length,
      active: mine === (value === "mine"),
      ...{ "data-action": "merge-lanes", "data-merge-lanes": value },
    });
  const tabs =
    tab("all", "All lanes", every) + (lanes.userId === null ? "" : tab("mine", "My lanes", own));
  const search =
    inLanes.length || query
      ? filterField({
          id: "merge-search",
          name: "q",
          label: "Issue, title, PR, branch, repo",
          defaultValue: lanes.query ?? "",
          autoComplete: "off",
          spellCheck: false,
          "aria-keyshortcuts": "/",
          ...{ "data-merge-search": "" },
        })
      : "";
  const empty = !shown.length
    ? query && inLanes.length
      ? `<div class="mq-empty" role="status"><p>No pull requests match “${esc(query)}”.</p><p>Search by issue id, title, pull request number, branch, state or repository.</p><button type="button" data-action="merge-search-clear">Clear search</button></div>`
      : `<div class="mq-empty" role="status"><p>${mine ? "None of your lanes has work waiting to merge." : "Nothing is waiting to merge."}</p><p>Pull requests appear here once Closeout accepts them.</p></div>`
    : waiting.length || query
      ? ""
      : `<div class="mq-empty" role="status"><p>${mine ? "None of your lanes has work waiting to merge." : "Nothing is waiting to merge."}</p></div>`;
  return `<div class="merge-queue">${toolbar("Merge queue", tabs, search)}${renderPushOutages(queue)}<div data-design-primitive="">${empty}${waiting.map((group) => laneSection(rows, group)).join("")}${finished(rows, "Back with the agent", back)}${finished(rows, "Recently merged", merged)}</div>${keyboardFooter({ shortcuts: SHORTCUTS })}</div>`;
}

function matching(queue: MergeQueueResponse, group: Group, query: string): Group[] {
  if (!query) return [group];
  const needle = query.toLowerCase();
  const has = (fields: (string | null | undefined)[]) =>
    fields.some((field) => field?.toLowerCase().includes(needle));
  const hit = (entry: StatusMergeEntry | StatusMergeOutcome, states: string[]) => {
    const item = queue.issues.find((candidate) => candidate.id === entry.itemId);
    return has([
      entry.itemId,
      item?.title,
      entry.repository,
      item?.pr ? `#${item.pr.number}` : null,
      item?.pr?.title,
      item?.pr?.state,
      item?.branch,
      ...states,
    ]);
  };
  const named = has([group.name, group.owner, group.repository]);
  const waiting = group.waiting.filter(
    (entry) =>
      named ||
      hit(entry, [
        entry.waitingFor,
        // The sentence of a task behind another one names that other task.
        ...(entry.waitingFor === "ahead" ? [] : [waitStatus(queue, group, entry).text]),
      ]),
  );
  const history = group.history.filter(
    (entry) => named || hit(entry, [entry.outcome, outcomeText(entry)]),
  );
  return named || waiting.length || history.length ? [{ ...group, waiting, history, named }] : [];
}

type Group = {
  key: string;
  name: string;
  owner: string;
  ownerId: string | null;
  /** Null gathers the tasks Paws knows no repository for. */
  repository: string | null;
  settings: StatusMergeSettings;
  waiting: StatusMergeEntry[];
  history: StatusMergeOutcome[];
  /** The search matches the lane itself, so it shows even with nothing waiting. */
  named?: boolean;
};

function groups(queue: MergeQueueResponse): Group[] {
  const byLane = new Map<string, Group>();
  const group = (entry: StatusMergeEntry | StatusMergeOutcome): Group => {
    const item = queue.issues.find((candidate) => candidate.id === entry.itemId);
    const ownerId = item?.ownerId ?? null;
    const key = JSON.stringify([entry.repository, item?.project?.id, ownerId ?? item?.owner]);
    let found = byLane.get(key);
    if (!found) {
      const name = item?.project?.name ?? "No project";
      const owner = item?.owner ?? "No owner";
      const { repository, settings } = entry;
      found = { key, name, owner, ownerId, repository, settings, waiting: [], history: [] };
      byLane.set(key, found);
    }
    return found;
  };
  for (const entry of queue.entries) group(entry).waiting.push(entry);
  for (const entry of queue.history) group(entry).history.push(entry);
  for (const found of byLane.values()) {
    // An issue rule changes one task, not the lane. The header shows the settings most tasks there
    // use; a task its rule sets apart says so in its open row.
    const plain = [...found.waiting, ...found.history].find(
      (entry) => entry.settings.rule === null,
    );
    if (plain) found.settings = plain.settings;
    found.waiting.sort(
      (left, right) =>
        (left.position ?? Number.MAX_SAFE_INTEGER) - (right.position ?? Number.MAX_SAFE_INTEGER) ||
        left.acceptedAt.localeCompare(right.acceptedAt),
    );
    found.history.sort((left, right) => right.at.localeCompare(left.at));
  }
  return [...byLane.values()].sort((left, right) =>
    left.repository === right.repository
      ? left.name.localeCompare(right.name) || left.owner.localeCompare(right.owner)
      : left.repository === null
        ? 1
        : right.repository === null
          ? -1
          : left.repository.localeCompare(right.repository),
  );
}

function laneSection(rows: Rows, group: Group): string {
  const id = `merge-lane-${group.key.replace(/[^A-Za-z0-9-]/g, "-")}`;
  const chips = group.repository === null ? [] : policy(group.settings);
  const list = group.waiting.length
    ? `<div role="list">${group.waiting.map((entry) => waitingRow(rows, group, entry)).join("")}</div>`
    : `<p class="mq-empty">No pull requests waiting.</p>`;
  return `<section class="mq-lane" data-merge-lane="${esc(group.key)}" aria-labelledby="${esc(id)}"><header class="mq-head"><h2 id="${esc(id)}">${esc(group.name)}</h2><span class="mq-sub">${esc(group.owner)} · ${esc(group.repository ?? "repository not known")}</span>${chips.map((label) => `<span class="mq-chip">${esc(label)}</span>`).join("")}</header>${list}</section>`;
}

function policy(settings: StatusMergeSettings): string[] {
  const after = AFTER_MAIN_MOVES[settings.mainMoved];
  return [
    `Merge order: ${settings.order === "queue" ? "queue" : "each when green"}`,
    ...(after ? [`After main moves: ${after}`] : []),
  ];
}

const AFTER_MAIN_MOVES: Record<StatusMergeSettings["mainMoved"], string | null> = {
  ci: "re-check CI",
  closeout: "re-run Closeout",
  overlap: "re-check CI if files overlap",
  green: null,
};

function waitingRow(rows: Rows, group: Group, entry: StatusMergeEntry): string {
  const { queue } = rows;
  const item = queue.issues.find((candidate) => candidate.id === entry.itemId);
  const id = esc(entry.itemId);
  const open = rows.open(entry.itemId);
  const steps = mergeSteps(entry, isMerging(entry, item));
  const status = waitStatus(queue, group, entry);
  const place =
    entry.position ??
    (group.settings.order === "queue" ? `<span aria-label="No place yet">–</span>` : "");
  const segments = steps.map((step) => `<i data-step="${step.state}"></i>`).join("");
  const accepted = `Closeout accepted it ${ago(entry.acceptedAt, queue.generatedAt)}`;
  return `<div role="listitem" class="ds-row mq-row" data-merge-item="${id}" data-merge-row="${id}"${rows.selected === entry.itemId ? ' data-selected="true"' : ""}><span class="mq-place">${place}</span>${issueCells(item, entry.itemId)}${pullLink(item)}<button type="button" class="mq-status" id="merge-toggle-${id}" data-action="merge-expand" aria-expanded="${open}" title="${esc([status.text, status.title, ...notes(group, entry)].filter(Boolean).join(" · "))}">${statusGlyph({ state: status.glyph, glyphOnly: true })}<span class="mq-segments" aria-hidden="true">${segments}</span><span class="mq-text">${esc(status.text)}</span></button><span class="mq-age" title="${esc(accepted)}">${age(entry.acceptedAt, queue.generatedAt)}</span>${open ? openRow(queue, group, entry, item, steps) : ""}</div>`;
}

function openRow(
  queue: MergeQueueResponse,
  group: Group,
  entry: StatusMergeEntry,
  item: MergeQueueIssue | undefined,
  steps: StatusMergeStep[],
): string {
  const line = steps
    .map(
      (step) =>
        `<li data-merge-step="${step.state}">${statusGlyph({ ...STEP_GLYPH[step.state], glyphOnly: true })}<span>${esc(step.name)}</span>${step.detail ? `<code>${esc(step.detail)}</code>` : ""}</li>`,
    )
    .join("");
  const phase = item?.currentPhase;
  const about = [
    ...(phase
      ? [
          `<span data-current-phase="${esc(phase.kind)}" title="${esc(phaseLine(phase, queue.generatedAt))}"><span>${esc(phase.text)}</span> <span class="phase-time">${phaseTimeHtml(phase, queue.generatedAt, "line")}</span></span>`,
        ]
      : []),
    ...(entry.waiting ? [`<span>${ciWaitLine(entry.waiting)}</span>`] : []),
    ...notes(group, entry).map((note) => `<span>${esc(note)}</span>`),
  ];
  return `<div class="mq-open"><ol class="mq-steps" aria-label="Merge steps">${line}</ol>${about.length ? `<div class="mq-notes">${about.join("")}</div>` : ""}</div>`;
}

const STEP_GLYPH: Record<StepState, { state: ItemState; label: string }> = {
  done: { state: "merged", label: "Done" },
  run: { state: "running", label: "In progress" },
  wait: { state: "queued", label: "Not started" },
};

/** How far the four steps are, from what the task waits for. `mergeable(S)` asks in this order. */
const STEPS_AT: Record<MergeWaitReason, readonly [StepState, StepState, StepState, StepState]> = {
  ahead: ["wait", "wait", "wait", "wait"],
  rate_limit: ["wait", "wait", "wait", "wait"],
  branch_update: ["run", "wait", "wait", "wait"],
  closeout: ["done", "run", "wait", "wait"],
  ci: ["done", "done", "run", "wait"],
  review: ["done", "done", "done", "wait"],
};

/** A step's detail is a commit when it starts with one. Any other text reads as a note. */
const COMMIT = /^[0-9a-f]{7,40}\b/;

/**
 * The four merge steps. The states come from the merge job when it reports one, otherwise from
 * what the task waits for: a parked job reports every step as waiting.
 */
function mergeSteps(entry: StatusMergeEntry, merging: boolean): StatusMergeStep[] {
  const [rebase, closeout] = entry.steps;
  const squash = entry.steps.length > 2 ? entry.steps.at(-1) : undefined;
  const check = entry.steps.length > 3 ? entry.steps[2] : undefined;
  const main = /\bonto main ([0-9a-f]{7,40})\b/.exec(entry.detail ?? "")?.[1] ?? null;
  const known = !merging && entry.steps.some((step) => step.state !== "wait");
  const [a, b, c, d]: readonly StepState[] = merging
    ? ["done", "done", "done", "run"]
    : known
      ? [
          rebase?.state ?? "wait",
          closeout?.state ?? "wait",
          check?.state ?? "wait",
          squash?.state ?? "wait",
        ]
      : STEPS_AT[entry.waitingFor];
  const commit = (step: StatusMergeStep | undefined) =>
    COMMIT.exec(step?.detail ?? "")?.[0] ?? null;
  return [
    { name: "Rebase onto main", state: a!, detail: commit(rebase) ?? main },
    { name: "Re-run Closeout", state: b!, detail: commit(closeout) },
    { name: "Check closeout-verified", state: c!, detail: commit(check) },
    { name: "Squash merge", state: d!, detail: commit(squash) },
  ];
}

function isMerging(entry: StatusMergeEntry, item: MergeQueueIssue | undefined): boolean {
  return (
    item?.mergePhase === "merging" ||
    (entry.steps.length > 0 && entry.steps.every((step) => step.state === "done"))
  );
}

type WaitStatus = { glyph: ItemState; text: string; title?: string };

/** "Waiting on CI · 4 of 6 checks", "Waiting for ENG-101", "Merging · batch of 2". */
function waitStatus(queue: MergeQueueResponse, group: Group, entry: StatusMergeEntry): WaitStatus {
  const issue = (itemId: string) => queue.issues.find((candidate) => candidate.id === itemId);
  if (isMerging(entry, issue(entry.itemId))) {
    const batch = group.waiting.filter((each) => isMerging(each, issue(each.itemId))).length;
    return { glyph: "merge_queue", text: batch > 1 ? `Merging · batch of ${batch}` : "Merging" };
  }
  const detail = entry.detail ?? "";
  if (/out of disk space/.test(detail))
    return { glyph: "awaiting_input", text: "Paws's host is out of disk space" };
  if (/^Waiting for a runner slot/.test(detail))
    return { glyph: "queued", text: "Waiting for a runner slot" };
  switch (entry.waitingFor) {
    case "ci": {
      const { passed, total, startedAt } = entry.ciWait ?? {};
      const [, done, all] = total
        ? [null, passed, total]
        : (/(\d+) of (\d+) checks/.exec(detail) ?? []);
      return {
        glyph: "running",
        text: all ? `Waiting on CI · ${done} of ${all} checks` : "Waiting on CI",
        ...(startedAt ? { title: `${ciMinutes(startedAt, queue.generatedAt)} min` } : {}),
      };
    }
    case "ahead": {
      const said = /^Starts when (\S+) merges/.exec(detail)?.[1];
      const pull = group.waiting.find(
        (each) => `#${issue(each.itemId)?.pr?.number ?? ""}` === said,
      )?.itemId;
      const ahead = entry.after?.itemId ?? pull ?? said;
      return { glyph: "queued", text: ahead ? `Waiting for ${ahead}` : "Waiting for its turn" };
    }
    case "review":
      return {
        glyph: "awaiting_input",
        text: /^Changes were requested/.test(detail) ? "Changes requested" : "Waiting for review",
      };
    case "branch_update":
      return { glyph: "running", text: "Updating the branch" };
    case "closeout":
      return { glyph: "verifying", text: "Re-checking, keeps its place" };
    case "rate_limit":
      return { glyph: "queued", text: "Waiting for GitHub's rate limit" };
  }
}

/** What the row's own sentence, steps and lane header do not already say. */
function notes(group: Group, entry: StatusMergeEntry): string[] {
  const lines: string[] = [];
  const file = entry.after?.files[0]?.split("/").pop();
  if (file) lines.push(`Both change ${file}`);
  const detail = entry.detail?.replace(/\.$/, "");
  if (detail && !SAID.test(detail)) lines.push(detail);
  for (const step of entry.steps)
    if (step.detail && !COMMIT.test(step.detail)) lines.push(`${step.name}: ${step.detail}`);
  const own = entry.settings;
  if (
    own.rule &&
    (own.order !== group.settings.order || own.mainMoved !== group.settings.mainMoved)
  )
    lines.push(`${own.rule} rule: ${policy(own).join(", ").toLowerCase()}`);
  return lines;
}

const SAID =
  /^(Starts when \S+ merges|Re-checking, keeps its place|Waiting for CI on the candidate commit|Waiting for an approving review on the pull request|Waiting for a runner slot|Branch updated onto main [0-9a-f]+\. CI \d+ of \d+ checks done)$/;

function finished(rows: Rows, title: string, entries: StatusMergeOutcome[]): string {
  if (!entries.length) return "";
  const id = `merge-${title.toLowerCase().replaceAll(" ", "-")}`;
  return `<section class="mq-lane mq-finished" aria-labelledby="${id}"><header class="mq-head"><h2 id="${id}">${title}</h2><span class="mq-sub">last 24 hours · ${entries.length}</span></header><div role="list">${entries.map((entry) => finishedRow(rows, entry)).join("")}</div></section>`;
}

function finishedRow(rows: Rows, entry: StatusMergeOutcome): string {
  const { queue } = rows;
  const item = queue.issues.find((candidate) => candidate.id === entry.itemId);
  const id = esc(entry.itemId);
  const merged = entry.outcome === "merged";
  const when = `${entry.repository ? `${entry.repository} · ` : ""}${ago(entry.at, queue.generatedAt)}`;
  return `<div role="listitem" class="ds-row mq-row" data-merge-outcome="${id}" data-merge-row="${id}"${rows.selected === entry.itemId ? ' data-selected="true"' : ""}><span class="mq-place">${statusGlyph({ state: merged ? "merged" : "stopped", glyphOnly: true, ...(merged ? {} : { label: "Left the queue" }) })}</span>${issueCells(item, entry.itemId)}${pullLink(item)}<span class="mq-status" title="${esc(when)}"><span class="mq-text">${esc(outcomeText(entry))}</span></span><span class="mq-age" title="${esc(when)}">${age(entry.at, queue.generatedAt)}</span></div>`;
}

function outcomeText(entry: StatusMergeOutcome): string {
  if (entry.outcome === "merged") return "merged to main";
  return entry.reason === "conflict" ? "merge conflict, sent back" : "CI failed, sent back";
}

function issueCells(item: MergeQueueIssue | undefined, id: string): string {
  const href = routeHref({ view: "issues", id });
  const title = item?.title ?? "";
  return `<a class="mq-id" href="${href}" data-merge-open>${esc(id)}</a><a class="mq-title" href="${href}" tabindex="-1" title="${esc(title)}">${esc(title)}</a>`;
}

function pullLink(item: MergeQueueIssue | undefined): string {
  if (!item?.pr) return "<span></span>";
  const href = safeHref(item.pr.url);
  return href
    ? `<a class="mq-pull" href="${esc(href)}" target="_blank" rel="noopener noreferrer" data-merge-pull aria-label="Pull request ${item.pr.number}">#${item.pr.number}</a>`
    : `<span class="mq-pull">#${item.pr.number}</span>`;
}

/** "6m", "3h", "2d": one unit, so the column stays narrow. The title has the rest. */
function age(iso: string, now: string): string {
  const minutes = Math.floor((Date.parse(now) - Date.parse(iso)) / 60_000);
  if (Number.isNaN(minutes)) return "";
  if (minutes < 60) return `${Math.max(0, minutes)}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}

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
import { filterField, filterTab, statusGlyph } from "./ui/design-markup";
import { renderPushOutages } from "./push-outage";
import { routeHref } from "./route";

import {
  ArrowRight,
  ChevronDown,
  CircleCheck,
  CircleMinus,
  CircleX,
  Clock3,
  GitBranch,
  GitMerge,
  RefreshCw,
} from "lucide-react";
import { actionStyle, heading, icon, workToolbar } from "./work-pages";

export type LaneFilter = "all" | "mine";

export interface MergeLanes {
  filter: LaneFilter;
  userId: string | null;
  query?: string;
  /* Invariant: The row the keys act on. The first one shown until a person moves. */
  selected?: string | null;
  /* Invariant: The rows a person opened or closed. The first waiting row is open until they close it. */
  opened?: ReadonlyMap<string, boolean>;
}

type Rows = { queue: MergeQueueResponse; selected: string | null; open(itemId: string): boolean };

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
  const header = heading(
    "Merge queue",
    "Track pull requests from Closeout through CI and merge.",
    `<button type="button" ${actionStyle("outline")} data-action="refresh">${icon(RefreshCw)}Refresh checks</button>`,
  );
  const waitingCount = waiting.reduce((n, g) => n + g.waiting.length, 0);
  return `<div data-design-primitive=""><div class="wp-view" data-merge-queue>${header}${workToolbar(tabs, search)}${renderPushOutages(queue)}<div class="wp-split"><div><h2 class="line">Waiting to merge <small>${waitingCount}</small></h2>${empty}${waiting.map((group) => laneSection(rows, group)).join("")}${finished(rows, "Back with the agent", back)}${finished(rows, "Recently merged", merged)}</div>${rail(rows, shown)}</div></div></div>`;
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
  repository: string | null;
  settings: StatusMergeSettings;
  waiting: StatusMergeEntry[];
  history: StatusMergeOutcome[];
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
  const item = queue.issues.find((i) => i.id === entry.itemId);
  const status = waitStatus(queue, group, entry);
  const steps = mergeSteps(entry, isMerging(entry, item));
  const position =
    entry.position ??
    (group.settings.order === "queue" ? '<span aria-label="No place yet">–</span>' : "");
  return renderRow(
    rows,
    entry,
    item,
    status,
    entry.acceptedAt,
    String(position),
    () => openRow(queue, group, entry, item, steps),
    notes(group, entry),
  );
}

function renderRow(
  rows: Rows,
  entry: StatusMergeEntry | StatusMergeOutcome,
  item: MergeQueueIssue | undefined,
  status: WaitStatus,
  at: string,
  position: string,
  body: () => string,
  extra: string[] = [],
) {
  const id = esc(entry.itemId);
  const open = rows.open(entry.itemId);
  const active = rows.selected === entry.itemId;
  const href = routeHref({ view: "issues", id: entry.itemId });
  const label = [status.text, status.title, ...extra].filter(Boolean).join(" · ");
  const meta = [entry.repository ?? "repository not known", item?.owner]
    .filter(Boolean)
    .join(" · ");
  return `<div role="listitem" class="wp-pr" data-merge-${"at" in entry ? "outcome" : "item"}="${id}" data-merge-row="${id}"${active ? ' data-selected="true"' : ""} data-active="${active}">
 <div class="wp-pr-head"><button type="button" id="merge-toggle-${id}" aria-label="${esc(item?.title || entry.itemId)}" data-action="merge-expand" aria-expanded="${open}" title="${esc(label)}">${icon(ChevronDown)}</button>
 ${statusGlyph({ state: status.glyph, glyphOnly: true })}
 <div class="ov-name"><b>${esc(item?.title ?? entry.itemId)}</b><small>${position ? position + " · " : ""}<a href="${href}" data-merge-open>${id}</a> · ${esc(meta)} ${pullLink(item)}</small></div>
 <span class="mq-text">${esc(status.text)}</span><time title="${esc(ago(at, rows.queue.generatedAt))}">${age(at, rows.queue.generatedAt)}</time></div>
 ${open ? `<div class="wp-pr-body">${item?.branch ? `<div class="wp-branch line">${icon(GitBranch)}<code>${esc(item.branch)}</code>${icon(ArrowRight)}<code>main</code></div>` : ""}${body()}<a ${actionStyle("outline")} href="${href}">Open ${id}${icon(ArrowRight)}</a></div>` : ""}
 </div>`;
}

function checks(entry: StatusMergeEntry) {
  const ci = entry.ciWait?.checks ?? [];
  if (!ci.length) return "";
  return ci
    .map((c) => {
      const href = safeHref(c.url ?? "");
      const name = href
        ? `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer">${esc(c.name)}</a>`
        : esc(c.name);
      const duration =
        c.startedAt && c.completedAt
          ? Math.max(0, Math.round((Date.parse(c.completedAt) - Date.parse(c.startedAt)) / 1000))
          : null;
      const elapsed =
        duration !== null && Number.isFinite(duration)
          ? (duration >= 60 ? Math.floor(duration / 60) + "m " : "") + (duration % 60) + "s"
          : null;
      return `<div class="line wp-check" data-state="${c.state}">${icon(c.state === "passed" ? CircleCheck : c.state === "failed" ? CircleX : c.state === "skipped" ? CircleMinus : Clock3)}${name}<small>${c.state === "passed" && elapsed ? elapsed : c.state}</small></div>`;
    })
    .join("");
}

function rail(rows: Rows, lanes: Group[]): string {
  const { queue, selected } = rows;
  const entry =
    queue.entries.find((e) => e.itemId === selected) ??
    queue.history.find((e) => e.itemId === selected);
  if (!entry) return "";
  const item = queue.issues.find((i) => i.id === selected);
  const group = lanes.find((g) =>
    "waitingFor" in entry ? g.waiting.includes(entry) : g.history.includes(entry),
  );
  if (!group) return "";
  const facts = [
    ["Repository", entry.repository ?? "Unknown"],
    ["Project", group.name],
    ["Owner", group.owner],
    ["Method", "Squash"],
    ["Merge order", entry.settings.order === "queue" ? "Queue" : "Each when green"],
    ["After main moves", AFTER_MAIN_MOVES[entry.settings.mainMoved]],
  ];
  const progress =
    "waitingFor" in entry
      ? mergeSteps(entry, isMerging(entry, item))
          .map(
            (s) =>
              `<div class="line wp-step">${statusGlyph({ ...STEP_GLYPH[s.state], glyphOnly: true })}${esc(s.name)}<small>${STEP_GLYPH[s.state].label}</small></div>`,
          )
          .join("")
      : "";
  return `<div class="wp-rail"><h2 class="line">${icon(GitMerge)}Merge lane</h2><p>${pullLink(item)} ${esc("waitingFor" in entry ? waitStatus(queue, group, entry).text : outcomeText(entry))}</p>
 <dl>${facts.map(([k, v]) => (v ? `<div class="line"><dt>${k}</dt><dd>${esc(v)}</dd></div>` : "")).join("")}</dl>
 ${progress ? `<h2>Progress${item?.pr ? " · #" + item.pr.number : ""}</h2>${progress}` : ""}
 <a class="wp-link line" href="${routeHref({ view: "issues", id: entry.itemId })}"><code>${esc(entry.itemId)}</code>${esc(item?.title ?? "Open issue")}${icon(ArrowRight)}</a></div>`;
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
  const ci = entry.ciWait?.checks ?? [];
  const segments = ci.length
    ? ci.map((c) => `<i data-ci="${c.state}"></i>`)
    : steps.map((step) => `<i data-step="${step.state}"></i>`);
  const list = `<ol class="mq-steps" aria-label="Merge steps">${line}</ol>`;
  return `<div class="wp-track" aria-hidden="true">${segments.join("")}</div>${checks(entry)}<div class="wp-merge">${ci.length ? `<details><summary>Merge steps</summary>${list}</details>` : list}${about.length ? `<div class="mq-notes">${about.join("")}</div>` : ""}</div>`;
}

const STEP_GLYPH: Record<StepState, { state: ItemState; label: string }> = {
  done: { state: "merged", label: "Done" },
  run: { state: "running", label: "In progress" },
  wait: { state: "queued", label: "Not started" },
};

const STEPS_AT: Record<MergeWaitReason, readonly [StepState, StepState, StepState, StepState]> = {
  ahead: ["wait", "wait", "wait", "wait"],
  rate_limit: ["wait", "wait", "wait", "wait"],
  branch_update: ["run", "wait", "wait", "wait"],
  closeout: ["done", "run", "wait", "wait"],
  ci: ["done", "done", "run", "wait"],
  review: ["done", "done", "done", "wait"],
  flow: ["done", "done", "wait", "wait"],
};

const COMMIT = /^[0-9a-f]{7,40}\b/;

/* Why: The four merge steps. The states come from the merge job when it reports one, otherwise from what the task waits for: a parked job reports every step as waiting. */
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
      return { glyph: "queued", text: "Waiting for the code host's rate limit" };
    case "flow":
      return { glyph: "awaiting_input", text: "Waiting for its workflow" };
  }
}

/* Invariant: What the row's own sentence, steps and lane header do not already say. */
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
  const status: WaitStatus = {
    glyph: entry.outcome === "merged" ? "merged" : "stopped",
    text: outcomeText(entry),
  };
  return renderRow(
    rows,
    entry,
    item,
    status,
    entry.at,
    "",
    () => `<p>${esc(status.text)} · ${esc(ago(entry.at, queue.generatedAt))}</p>`,
  );
}

function outcomeText(entry: StatusMergeOutcome): string {
  if (entry.outcome === "merged") return "merged to main";
  return entry.reason === "conflict" ? "merge conflict, sent back" : "CI failed, sent back";
}

function pullLink(item: MergeQueueIssue | undefined): string {
  if (!item?.pr) return "<span></span>";
  const href = safeHref(item.pr.url);
  return href
    ? `<a class="mq-pull" href="${esc(href)}" target="_blank" rel="noopener noreferrer" data-merge-pull aria-label="Pull request ${item.pr.number}">#${item.pr.number}</a>`
    : `<span class="mq-pull">#${item.pr.number}</span>`;
}

/* Why: "6m", "3h", "2d": one unit, so the column stays narrow. The title has the rest. */
function age(iso: string, now: string): string {
  const minutes = Math.floor((Date.parse(now) - Date.parse(iso)) / 60_000);
  if (Number.isNaN(minutes)) return "";
  if (minutes < 60) return `${Math.max(0, minutes)}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}

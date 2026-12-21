import type { ItemState, StatusQuestion, StatusSplit, StatusSplitChild } from "../contract";
import { esc, plainTask, safeHref } from "./format";
import { detailGlyph } from "./issue-detail";
import { closedQuestionNotices, sentReplyNotice, trackQuestions } from "./issue-questions";
import { LINK_ASK_ACTIONS, LINK_ASK_ANCHORS } from "./link-ask";
import { questionAnswerLocked, rememberQuestionTarget, sentReplies } from "./question-answer";
import { questionAnswerForm, questionOptions } from "./questions";
import { routeHref } from "./route";

/** Where a filed sub-issue opens: its own Paws issue page, else its tracker page. */
function childHref(child: StatusSplitChild): { href: string; external: boolean } | null {
  const id = childItemId(child);
  if (id) return { href: routeHref({ view: "issues", id }), external: false };
  const url = child.url ? safeHref(child.url) : null;
  return url ? { href: url, external: true } : null;
}

/** The child's Paws item id, present only when the viewer can open the child's page. */
export function childItemId(child: StatusSplitChild): string | null {
  if (!child.path) return null;
  return decodeURIComponent(child.path.split("/").pop() ?? "") || null;
}

export function childLink(child: StatusSplitChild): string {
  const label = `<span class="lin-id">${esc(child.identifier)}</span>`;
  const target = childHref(child);
  if (!target) return label;
  const external = target.external ? ' target="_blank" rel="noopener noreferrer"' : "";
  return `<a href="${esc(target.href)}"${external}>${label}</a>`;
}

export type ChildProgressKind =
  | "merged"
  | "question"
  | "blocked"
  | "working"
  | "checking"
  | "merging"
  | "waiting"
  | "failed"
  | "stopped"
  | "completed"
  | "unseen"
  | "not_filed";

export type ChildStageState = "done" | "current" | "upcoming" | "not_reached";

export interface ChildStage {
  id: "implementation" | "verification" | "merge";
  name: string;
  state: ChildStageState;
  text: string;
}

export interface ChildProgress {
  position: number;
  title: string;
  child?: StatusSplitChild;
  kind: ChildProgressKind;
  label: string;
  glyph: ItemState;
  /** Earlier sub-issues this one waits for that have not merged, named as the page shows them. */
  waitsOn: string[];
  /** Earlier sub-issues this one waits for, merged or not. */
  dependsOn: string[];
  stages: ChildStage[];
}

const STAGE_NAMES = {
  implementation: "Implementation",
  verification: "Verification",
  merge: "Merge",
} as const;

const STAGE_IDS = ["implementation", "verification", "merge"] as const;

/** Stages up to `at` done, `at` current with `text`, the rest upcoming or not reached. */
function stagesAt(at: number, text: string, ended = false): ChildStage[] {
  return STAGE_IDS.map((id, index) => ({
    id,
    name: STAGE_NAMES[id],
    ...(index < at
      ? { state: "done" as const, text: "Done" }
      : index === at
        ? { state: "current" as const, text }
        : ended
          ? { state: "not_reached" as const, text: "Not reached" }
          : { state: "upcoming" as const, text: "Not started" }),
  }));
}

function childAt(split: StatusSplit, position: number): StatusSplitChild | undefined {
  return split.children.find((entry) => entry.position === position);
}

/** How a dependency is named: its filed identifier, else its draft number and title. */
function dependencyName(split: StatusSplit, position: number): string {
  const child = childAt(split, position);
  if (child) return child.identifier;
  const draft = split.drafts[position];
  return draft ? `${position + 1}. ${draft.title}` : `${position + 1}`;
}

/**
 * One sub-issue's place in the split. Merged comes only from the split's own merge record, the
 * authoritative completion; dependencies come only from the stored proposal's order.
 */
export function childProgress(split: StatusSplit, position: number): ChildProgress {
  const draft = split.drafts[position]!;
  const child = childAt(split, position);
  const dependsOn = draft.waitsFor.filter((at) => at !== position && split.drafts[at]);
  const waiting = dependsOn.filter((at) => childAt(split, at)?.merged !== true);
  const waitsOn = waiting.map((at) => dependencyName(split, at));
  const base = {
    position,
    title: draft.title,
    ...(child ? { child } : {}),
    waitsOn,
    dependsOn: dependsOn.map((at) => dependencyName(split, at)),
  };
  const blocked = (glyph: ItemState): ChildProgress => ({
    ...base,
    kind: "blocked",
    label: `Blocked until ${waitsOn.join(" and ")} ${waitsOn.length === 1 ? "merges" : "merge"}`,
    glyph,
    stages: stagesAt(0, "Blocked"),
  });
  if (child === undefined) {
    if (waitsOn.length) return blocked("queued");
    return {
      ...base,
      kind: "not_filed",
      label: split.filedAt === null ? "Not filed yet" : "Not filed",
      glyph: "queued",
      stages: [],
    };
  }
  if (child.merged)
    return { ...base, kind: "merged", label: "Merged", glyph: "merged", stages: stagesAt(3, "") };
  const state = child.state;
  if (state === undefined) {
    if (waitsOn.length) return blocked("queued");
    return { ...base, kind: "unseen", label: "Filed", glyph: "queued", stages: [] };
  }
  if (state === "awaiting_input" || (child.questions?.length ?? 0) > 0)
    return {
      ...base,
      kind: "question",
      label: "Needs an answer",
      glyph: "awaiting_input",
      stages: stagesAt(state === "verifying" ? 1 : state === "merge_queue" ? 2 : 0, "Needs you"),
    };
  switch (state) {
    case "queued":
    case "planning":
      return waitsOn.length
        ? blocked("queued")
        : { ...base, kind: "waiting", label: "Queued", glyph: "queued", stages: stagesAt(-1, "") };
    case "running":
      return {
        ...base,
        kind: "working",
        label: "Working",
        glyph: "running",
        stages: stagesAt(0, "In progress"),
      };
    case "verifying":
      return {
        ...base,
        kind: "checking",
        label: "Checking",
        glyph: "verifying",
        stages: stagesAt(1, "In progress"),
      };
    case "merge_queue":
      return {
        ...base,
        kind: "merging",
        label: "In the merge queue",
        glyph: "merge_queue",
        stages: stagesAt(2, "Waiting to merge"),
      };
    case "merged":
      // The item merged but the split has not recorded it yet: not done until it does.
      return {
        ...base,
        kind: "merging",
        label: "Merging",
        glyph: "merge_queue",
        stages: stagesAt(2, "Recording the merge"),
      };
    case "completed":
      return {
        ...base,
        kind: "completed",
        label: "Finished without a merge",
        glyph: "completed",
        stages: [...stagesAt(2, "", true).slice(0, 2), notMerged()],
      };
    case "stopped":
      return {
        ...base,
        kind: "stopped",
        label: "Stopped",
        glyph: "stopped",
        stages: stagesAt(0, "Stopped", true),
      };
    case "needs_human":
      return {
        ...base,
        kind: "failed",
        label: "Failed",
        glyph: "needs_human",
        stages: stagesAt(0, "Failed", true),
      };
  }
}

function notMerged(): ChildStage {
  return { id: "merge", name: STAGE_NAMES.merge, state: "not_reached", text: "No merge" };
}

export interface SplitTally {
  total: number;
  merged: number;
  kinds: Map<ChildProgressKind, number>;
}

export function splitTally(split: StatusSplit): SplitTally {
  const kinds = new Map<ChildProgressKind, number>();
  for (const index of split.drafts.keys()) {
    const { kind } = childProgress(split, index);
    kinds.set(kind, (kinds.get(kind) ?? 0) + 1);
  }
  return { total: split.drafts.length, merged: kinds.get("merged") ?? 0, kinds };
}

const TALLY_WORDS: [ChildProgressKind, string, string][] = [
  ["question", "needs an answer", "need an answer"],
  ["failed", "failed", "failed"],
  ["stopped", "stopped", "stopped"],
  ["blocked", "is blocked on a merge", "are blocked on a merge"],
  ["working", "is working", "are working"],
  ["checking", "is in verification", "are in verification"],
  ["merging", "is merging", "are merging"],
  ["waiting", "is queued", "are queued"],
  ["completed", "finished without a merge", "finished without a merge"],
];

/** The parent's progress line: merged out of all, then what the rest are doing. */
function tallyLine(split: StatusSplit, tally: SplitTally, identifier: string): string {
  const rest = TALLY_WORDS.flatMap(([kind, one, many]) => {
    const count = tally.kinds.get(kind) ?? 0;
    return count ? [`${count} ${count === 1 ? one : many}`] : [];
  });
  const merged = `${tally.merged} of ${tally.total} merged.`;
  if (split.closedAt !== null) return `${merged} ${identifier} is complete.`;
  if (tally.total > 0 && tally.merged === tally.total)
    return `${merged} Paws is completing ${identifier}.`;
  return rest.length ? `${merged} ${rest.join(", ")}.` : merged;
}

function stageList(progress: ChildProgress): string {
  if (progress.stages.length === 0) return "";
  const name = progress.child?.identifier ?? `Sub-issue ${progress.position + 1}`;
  return `<ol class="issue-split-stages" aria-label="${esc(`${name} progress`)}">${progress.stages
    .map(
      (stage) =>
        `<li data-stage="${stage.id}" data-stage-state="${stage.state}"${stage.state === "current" ? ' aria-current="step"' : ""}><span class="issue-stage-name">${esc(stage.name)}</span><span class="issue-stage-text">${esc(stage.text)}</span></li>`,
    )
    .join("")}</ol>`;
}

function dependencyLine(split: StatusSplit, progress: ChildProgress): string {
  if (progress.waitsOn.length)
    return `<p class="issue-meta" data-split-waits="${esc(progress.waitsOn.join(" "))}">Starts when ${esc(progress.waitsOn.join(" and "))} ${progress.waitsOn.length === 1 ? "merges" : "merge"}.</p>`;
  if (progress.dependsOn.length)
    return `<p class="issue-meta">Waited for ${esc(progress.dependsOn.join(" and "))}, now merged.</p>`;
  return split.drafts.length > 1 ? '<p class="issue-meta">Runs in parallel.</p>' : "";
}

function childRow(split: StatusSplit, index: number): string {
  const progress = childProgress(split, index);
  const { child } = progress;
  const id = child ? `${childLink(child)}` : `<span class="mono">${index + 1}</span>`;
  const unseen =
    progress.kind === "unseen"
      ? `<p class="issue-meta">There is no Paws item for ${esc(child!.identifier)} that you can open.</p>`
      : "";
  return `<li data-split-child="${index}" data-child-progress="${progress.kind}"><div class="issue-split-child-head">${detailGlyph(progress.glyph)}${id}<span class="min-w-0 issue-split-child-title">${esc(progress.title)}</span><span class="issue-meta">${esc(progress.label)}</span></div>${stageList(progress)}${dependencyLine(split, progress)}${unseen}</li>`;
}

/** One child's open question, with an inline reply when it is answerable in words here. */
function childQuestion(child: StatusSplitChild, itemId: string, question: StatusQuestion): string {
  const qid = esc(question.id);
  const pageHref = routeHref({ view: "issues", id: itemId });
  const target = `<a href="${esc(pageHref)}"><span class="lin-id">${esc(child.identifier)}</span></a>`;
  const body = plainTask(question.body);
  const prompt = body && body !== plainTask(question.title) ? `<p>${esc(body)}</p>` : "";
  const context = question.context
    ? `<p class="muted">${esc(plainTask(question.context))}</p>`
    : "";
  let answer: string;
  if (question.linkAsk) {
    const kind = question.linkAsk.kind;
    answer = `<div class="row wrap"><a class="btn" href="${esc(`${pageHref}#${LINK_ASK_ANCHORS[kind]}`)}">${esc(LINK_ASK_ACTIONS[kind])} on ${esc(child.identifier)}</a></div>`;
  } else if (question.answerable) {
    rememberQuestionTarget(question);
    const disabled = questionAnswerLocked(question.id) ? ' disabled=""' : "";
    answer = `${questionAnswerForm(question, questionOptions(question, disabled), disabled)}<p class="muted">Your reply goes to this question of ${esc(child.identifier)} only, and shows on its page.</p>`;
  } else {
    const options = questionOptions(question, "");
    answer = `${options ? `<div class="opts">${options}</div>` : ""}<p class="muted">Answer it in the source conversation, or <a href="${esc(pageHref)}">open ${esc(child.identifier)}</a>.</p>`;
  }
  return `<section class="issue-split-question" aria-labelledby="split-question-${qid}" data-split-question="${qid}" data-split-question-child="${esc(itemId)}"><h4 id="split-question-${qid}">${target} <span>${esc(plainTask(question.title))}</span></h4>${prompt}${context}${answer}</section>`;
}

/**
 * The children's open questions above the list, each naming its child, plus replies kept from
 * questions that closed and replies this tab sent. Only children the viewer can open have any.
 */
function childQuestions(split: StatusSplit, linear: boolean): string {
  const key = `split:${split.id}`;
  const entries = split.children.flatMap((child) => {
    const itemId = childItemId(child);
    return itemId === null
      ? []
      : (child.questions ?? []).map((question) => ({ child, itemId, question }));
  });
  const questions = entries.map((entry) => entry.question);
  trackQuestions(key, questions, questions);
  const open = new Set(questions.map((question) => question.id));
  const sent = split.children.flatMap((child) => {
    const itemId = childItemId(child);
    return itemId === null
      ? []
      : sentReplies(itemId, open).map((reply) =>
          sentReplyNotice(key, reply, `Your reply to ${child.identifier} was sent:`),
        );
  });
  const cards = entries
    .map(({ child, itemId, question }) => childQuestion(child, itemId, question))
    .join("");
  const notices = `${closedQuestionNotices(key, linear)}${sent.join("")}`;
  if (!cards && !notices) return "";
  const heading = entries.length
    ? `<h3 class="issue-split-children-heading">${entries.length === 1 ? "A sub-issue needs an answer" : `${entries.length} sub-issue questions need an answer`}</h3>`
    : "";
  return `<div class="issue-split-questions" data-split-questions="${entries.length}">${heading}${cards}${notices}</div>`;
}

/**
 * Filed sub-issues: the parent's progress, the children's open questions, then one row per
 * draft in dependency order with its implementation, verification and merge progress.
 */
export function splitChildren(split: StatusSplit, identifier: string, linear: boolean): string {
  if (split.children.length === 0) return "";
  const tally = splitTally(split);
  const meter = `<p class="issue-split-progress" data-split-merged="${tally.merged}" data-split-total="${tally.total}"><progress class="meter" max="${Math.max(1, tally.total)}" value="${tally.merged}" aria-label="${tally.merged} of ${tally.total} sub-issues merged"></progress><span>${esc(tallyLine(split, tally, identifier))}</span></p>`;
  const rows = split.drafts.map((_, index) => childRow(split, index)).join("");
  return `<h3 class="issue-split-children-heading">Sub-issues</h3>${meter}${childQuestions(split, linear)}<ul class="issue-split-children" role="list">${rows}</ul>`;
}

export interface SplitWait {
  merged: number;
  total: number;
  /** Open questions of children the viewer can open. */
  questions: number;
}

/**
 * Set while an approved split's children are still open: the parent's own item finished when it
 * handed the work to them, but the parent is done only once the split records every merge.
 */
export function splitWait(split: StatusSplit | undefined): SplitWait | null {
  if (split === undefined || split.closedAt !== null) return null;
  if (split.status !== "approved" && split.status !== "auto") return null;
  const { merged, total } = splitTally(split);
  const questions = split.children.reduce(
    (sum, child) => sum + (childItemId(child) === null ? 0 : (child.questions?.length ?? 0)),
    0,
  );
  return { merged, total, questions };
}

import type {
  IssueDetailResponse,
  ItemState,
  StatusQuestion,
  StatusSplit,
  StatusSplitChild,
} from "../contract";
import { pruneTextDrafts } from "./draft-store";
import { esc, plainTask, safeHref, utcClock } from "./format";
import { detailGlyph } from "./issue-detail";
import { closedQuestionNotices, trackQuestions } from "./issue-questions";
import type { IssueStatus } from "./issue-status";
import { LINK_ASK_ACTIONS, LINK_ASK_ANCHORS } from "./link-ask";
import {
  questionAnswerDraft,
  questionAnswerLocked,
  questionAnswerMessage,
  rememberQuestionTarget,
  sentReplies,
  type SentReply,
} from "./question-answer";
import { questionOptions } from "./questions";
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
    label: `Waiting for ${waitsOn.join(" and ")}`,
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
      label: "Needs your input",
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
        label: "Verifying changes",
        glyph: "verifying",
        stages: stagesAt(1, "In progress"),
      };
    case "merge_queue":
      return {
        ...base,
        kind: "merging",
        label: "In merge queue",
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

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

/** "both" for two sub-issues, "all 3" for more, "the" for one. */
function every(total: number): string {
  return total === 1
    ? "the sub-issue"
    : total === 2
      ? "both sub-issues"
      : `all ${total} sub-issues`;
}

function names(list: readonly string[]): string {
  return list.length <= 2
    ? list.join(" and ")
    : `${list.slice(0, -1).join(", ")} and ${list.at(-1)}`;
}

/** An approved split hands the parent's work to its sub-issues; the family view shows them. */
export function splitFamily(split: StatusSplit): boolean {
  return split.status === "approved" || split.status === "auto";
}

/** The parent's status line while, and after, its sub-issues carry the work. */
export function splitParentStatus(split: StatusSplit | undefined): IssueStatus | null {
  if (split === undefined || !splitFamily(split)) return null;
  const tally = splitTally(split);
  const asking = split.children.filter(
    (child) => childItemId(child) !== null && (child.questions?.length ?? 0) > 0,
  );
  if (split.closedAt !== null)
    return {
      kind: "done",
      glyph: "merged",
      label: `Done · ${capital(every(tally.total))} merged`,
    };
  if (asking.length)
    return {
      kind: "decision",
      glyph: "awaiting_input",
      label:
        asking.length === 1
          ? `${asking[0]!.identifier} needs your input`
          : `${asking.length} sub-issues need your input`,
    };
  if (split.filedAt === null)
    return { kind: "waiting", glyph: "queued", label: "Filing sub-issues" };
  if (tally.total > 0 && tally.merged === tally.total)
    return { kind: "waiting", glyph: "merge_queue", label: "Completing the split" };
  if (tally.merged === 0)
    return {
      kind: "waiting",
      glyph: "queued",
      label: `Waiting for ${every(tally.total)} to merge`,
    };
  const open = split.drafts.flatMap((_, index) =>
    childAt(split, index)?.merged === true ? [] : [dependencyName(split, index)],
  );
  return { kind: "waiting", glyph: "queued", label: `Waiting for ${names(open)} to merge` };
}

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** The row under the parent's heading: the approved split, one bar per sub-issue, merged count. */
export function splitBranch(split: StatusSplit): string {
  const { merged, total } = splitTally(split);
  const bars = split.drafts
    .map((_, index) => `<i${childAt(split, index)?.merged === true ? ' class="done"' : ""}></i>`)
    .join("");
  return `<div class="issue-family-branch" data-split-merged="${merged}" data-split-total="${total}">${detailGlyph("merged")}<span>${split.status === "auto" ? "Split approved automatically" : "Split approved"}</span><span class="issue-family-track" role="img" aria-label="${merged} of ${total} sub-issues merged">${bars}</span><b>${merged} of ${total} merged</b></div>`;
}

/** The glyph a stage shows: done stages pass, the current one takes the child's glyph. */
function stageGlyph(stage: ChildStage, progress: ChildProgress): ItemState {
  return stage.state === "done" ? "merged" : stage.state === "current" ? progress.glyph : "queued";
}

function stageList(progress: ChildProgress): string {
  if (progress.stages.length === 0) return "";
  const name = progress.child?.identifier ?? `Sub-issue ${progress.position + 1}`;
  return `<ol class="issue-family-stages" aria-label="${esc(`${name} progress`)}">${progress.stages
    .map(
      (stage, index) =>
        `${index ? '<li class="issue-family-stage-rule" aria-hidden="true"></li>' : ""}<li data-stage="${stage.id}" data-stage-state="${stage.state}"${stage.state === "current" ? ' aria-current="step"' : ""}>${detailGlyph(stageGlyph(stage, progress))}<span class="issue-stage-name">${esc(stage.name)}</span>${stage.text ? `<span class="sr-only issue-stage-text">${esc(stage.text)}</span>` : ""}</li>`,
    )
    .join("")}</ol>`;
}

/** One line under a child's stages: what it does now or waits for. */
function childNote(split: StatusSplit, progress: ChildProgress): string {
  const { child } = progress;
  switch (progress.kind) {
    case "merged":
      return child?.mergedAt ? `Merged at ${utcClock(child.mergedAt)} UTC.` : "Merged.";
    case "question":
      return "The agent paused to ask a question.";
    case "blocked":
      return `Work starts automatically after ${names(progress.waitsOn)} ${progress.waitsOn.length === 1 ? "merges" : "merge"}.`;
    case "unseen":
      return `There is no Paws item for ${child!.identifier} that you can open.`;
    case "working":
      return "The agent is implementing the change.";
    case "checking":
      return "Paws is verifying the change.";
    case "merging":
      return child?.state === "merged" ? "Paws is recording the merge." : "Waiting to merge.";
    case "failed":
      return "Execution stopped with an error.";
    case "stopped":
      return "Execution stopped. The branch is kept.";
    case "completed":
      return "The work finished without a pull request to merge.";
    case "not_filed":
      return split.filedAt === null
        ? "Paws is filing this sub-issue."
        : "Paws did not file this sub-issue.";
    case "waiting":
      if (progress.dependsOn.length) return `Waited for ${names(progress.dependsOn)}, now merged.`;
      return split.drafts.length > 1 ? "Runs in parallel." : "Queued.";
  }
}

/** A child's card: glyph, identifier, status and a link; its title, stages and one note. */
function childRow(split: StatusSplit, index: number): string {
  const progress = childProgress(split, index);
  const { child } = progress;
  const target = child ? childTarget(child) : null;
  const id = child
    ? `<code class="lin-id">${esc(child.identifier)}</code>`
    : `<code class="lin-id">${index + 1}</code>`;
  const open = target
    ? `<span class="issue-family-jump">${target.external ? "Open in tracker ↗" : "Open issue →"}</span>`
    : "";
  const body = `<div class="issue-family-child-head">${detailGlyph(progress.glyph)}${id}<span class="issue-family-light">${esc(progress.label)}</span>${open}</div><b class="issue-family-child-title">${esc(progress.title)}</b>${stageList(progress)}<p>${esc(childNote(split, progress))}</p>`;
  const attrs = `class="issue-family-child" data-split-child="${index}" data-child-progress="${progress.kind}"`;
  if (!target) return `<li ${attrs}>${body}</li>`;
  const external = target.external ? ' target="_blank" rel="noopener noreferrer"' : "";
  return `<li class="issue-family-child-item"><a ${attrs} href="${esc(target.href)}"${external}>${body}</a></li>`;
}

function childTarget(child: StatusSplitChild): { href: string; external: boolean } | null {
  return childHref(child);
}

/** One child's open question as the reply form above the sub-issues. */
function childQuestion(child: StatusSplitChild, itemId: string, question: StatusQuestion): string {
  const qid = esc(question.id);
  const pageHref = routeHref({ view: "issues", id: itemId });
  const body = plainTask(question.body);
  const prompt = body && body !== plainTask(question.title) ? `<p>${esc(body)}</p>` : "";
  const context = question.context ? `<p>${esc(plainTask(question.context))}</p>` : "";
  const heading = `<h2 id="split-question-${qid}">${detailGlyph("awaiting_input")}<span>${esc(plainTask(question.title))}</span></h2>`;
  const attrs = `class="issue-ask-child" aria-labelledby="split-question-${qid}" data-split-question="${qid}" data-split-question-child="${esc(itemId)}"`;
  if (question.linkAsk) {
    const kind = question.linkAsk.kind;
    return `<section ${attrs}>${heading}${prompt}${context}<div class="row wrap"><a class="btn" href="${esc(`${pageHref}#${LINK_ASK_ANCHORS[kind]}`)}">${esc(LINK_ASK_ACTIONS[kind])} on ${esc(child.identifier)}</a></div></section>`;
  }
  if (!question.answerable) {
    const options = questionOptions(question, "");
    return `<section ${attrs}>${heading}${prompt}${context}${options ? `<div class="opts">${options}</div>` : ""}<p class="muted">Answer it in the source conversation, or <a href="${esc(pageHref)}">open ${esc(child.identifier)}</a>.</p></section>`;
  }
  rememberQuestionTarget(question);
  const disabled = questionAnswerLocked(question.id) ? ' disabled=""' : "";
  const options = questionOptions(question, disabled);
  const field = `reply-${qid}`;
  const draft = questionAnswerDraft(question.id);
  return `<form ${attrs} data-question-answer="${qid}">${heading}${prompt}${context}${options ? `<div class="opts">${options}</div>` : ""}<label for="${field}">Reply to ${esc(child.identifier)}</label><div class="issue-ask-child-box"><textarea id="${field}" name="answer" rows="2" maxlength="10000" placeholder="Give the agent an answer…"${disabled}>${esc(draft)}</textarea><button class="btn primary" type="submit"${disabled}>Reply and resume</button>${draft ? `<button class="btn" type="button" data-discard-question-answer="${qid}">Discard draft</button>` : ""}</div><p class="muted" role="status">${esc(questionAnswerMessage(question.id))}</p></form>`;
}

/** A reply this tab sent to a child's question that has since closed. */
function sentChildReply(split: StatusSplit, child: StatusSplitChild, reply: SentReply): string {
  const progress = childProgress(split, child.position);
  const resumed =
    progress.kind === "working"
      ? "The agent resumed work."
      : progress.kind === "checking"
        ? "The agent resumed verification."
        : "";
  const dependents = split.drafts.flatMap((draft, index) =>
    index !== child.position &&
    draft.waitsFor.includes(child.position) &&
    childAt(split, index)?.merged !== true
      ? [dependencyName(split, index)]
      : [],
  );
  const after = dependents.length
    ? ` ${names(dependents)} will start when ${child.identifier} merges.`
    : "";
  const next = `${resumed}${after}`.trim();
  return `<section class="issue-ask-child" role="status" data-closed-question="${esc(reply.questionId)}" data-replied-question="${esc(reply.questionId)}"><h2>${detailGlyph("merged")}<span>${esc(`Reply sent to ${child.identifier}`)}</span></h2><p>${esc(plainTask(reply.title))}</p><blockquote>${esc(reply.answer)}</blockquote>${next ? `<p>${esc(next)}</p>` : ""}<button class="issue-text-action" type="button" data-dismiss-closed-question="${esc(reply.questionId)}" data-item="${esc(`split:${split.id}`)}">Dismiss</button></section>`;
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
  for (const child of split.children) {
    if (!child.questions) continue;
    const itemId = childItemId(child);
    if (itemId === null) continue;
    const openIds = new Set(child.questions.map((question) => question.id));
    const linkAskIds = new Set(
      child.questions.filter((question) => question.linkAsk).map((question) => question.id),
    );
    pruneTextDrafts("answer", itemId, (targetId) => openIds.has(targetId));
    pruneTextDrafts("link-ask", itemId, (targetId) => linkAskIds.has(targetId));
  }
  const open = new Set(questions.map((question) => question.id));
  const sent = split.children.flatMap((child) => {
    const itemId = childItemId(child);
    return itemId === null
      ? []
      : sentReplies(itemId, open).map((reply) => sentChildReply(split, child, reply));
  });
  const cards = entries
    .map(({ child, itemId, question }) => childQuestion(child, itemId, question))
    .join("");
  const notices = `${closedQuestionNotices(key, linear)}${sent.join("")}`;
  if (!cards && !notices) return "";
  return `<div class="issue-family-questions" data-split-questions="${entries.length}">${cards}${notices}</div>`;
}

function event(glyph: ItemState, title: string, text: string, at?: string): string {
  return `<li class="issue-family-event">${detailGlyph(glyph)}<b>${esc(title)}</b>${at ? `<time datetime="${esc(at)}">${esc(utcClock(at))}</time>` : ""}${text ? `<p>${esc(text)}</p>` : ""}</li>`;
}

/** What happened to the parent since the split, newest first, from stored times only. */
function parentActivity(split: StatusSplit, identifier: string): string {
  const count = split.drafts.length;
  const timed: [string, string][] = [];
  if (split.closedAt !== null)
    timed.push([
      split.closedAt,
      event(
        "merged",
        `${capital(every(count))} merged`,
        `Paws marked ${identifier} done.`,
        split.closedAt,
      ),
    ]);
  for (const child of split.children) {
    if (child.mergedAt) {
      const freed = split.drafts.flatMap((draft, index) =>
        index !== child.position && draft.waitsFor.includes(child.position)
          ? [dependencyName(split, index)]
          : [],
      );
      timed.push([
        child.mergedAt,
        event(
          "merged",
          `${child.identifier} merged`,
          freed.length ? `${names(freed)} can now go ahead.` : "",
          child.mergedAt,
        ),
      ]);
    }
    if (childItemId(child) !== null)
      for (const question of child.questions ?? [])
        timed.push([
          question.askedAt,
          event(
            "awaiting_input",
            `${child.identifier} asked for guidance`,
            plainTask(question.title),
            question.askedAt,
          ),
        ]);
  }
  if (split.filedAt !== null)
    timed.push([
      split.filedAt,
      event(
        "running",
        `Paws created ${plural(split.children.length, "sub-issue")}`,
        orderLine(split),
        split.filedAt,
      ),
    ]);
  timed.sort(([a], [b]) => Date.parse(b) - Date.parse(a));
  const approved =
    split.status === "auto"
      ? event(
          "merged",
          "Paws approved the split automatically",
          "This workspace has approved enough splits before.",
        )
      : event("merged", "Split approved", `Paws stopped work on ${identifier}.`);
  return `<section class="issue-family-activity" aria-labelledby="issue-family-activity"><h2 id="issue-family-activity">Parent activity</h2><ol>${timed.map(([, html]) => html).join("")}${approved}</ol></section>`;
}

function orderLine(split: StatusSplit): string {
  if (split.drafts.length < 2) return "";
  return split.drafts.some((draft) => draft.waitsFor.length > 0)
    ? "They change the same files, so the agent works on them in order."
    : "They run in parallel.";
}

/**
 * The parent's main column once a split is approved: replies its sub-issues wait for, one card
 * per draft in dependency order with its implementation, verification and merge progress, and
 * what happened to the parent. Answers go through the existing question answer path.
 */
export function splitChildren(split: StatusSplit, identifier: string, linear: boolean): string {
  const rows = split.drafts.map((_, index) => childRow(split, index)).join("");
  return `${childQuestions(split, linear)}<h2 class="issue-family-heading">Sub-issues</h2><ul class="issue-family-children" role="list">${rows}</ul>${parentActivity(split, identifier)}`;
}

/** How the sub-issues depend on each other now, for the parent's rail. */
function dependencyText(split: StatusSplit): string {
  const progress = split.drafts.map((_, index) => childProgress(split, index));
  if (progress.length > 0 && progress.every((entry) => entry.kind === "merged"))
    return "Every sub-issue merged. No dependencies remain.";
  const waiting = progress.filter((entry) => entry.waitsOn.length > 0);
  if (waiting.length)
    return waiting
      .map((entry) => {
        const name = entry.child?.identifier ?? `${entry.position + 1}. ${entry.title}`;
        return `${name} waits for ${names(entry.waitsOn)}. Paws starts it when ${entry.waitsOn.length === 1 ? "that change merges" : "those changes merge"}.`;
      })
      .join(" ");
  const freed = progress.filter((entry) => entry.dependsOn.length > 0);
  if (freed.length)
    return freed
      .map((entry) => {
        const name = entry.child?.identifier ?? `${entry.position + 1}. ${entry.title}`;
        return `${names(entry.dependsOn)} merged, so ${name} no longer waits.`;
      })
      .join(" ");
  return split.drafts.length > 1 ? "The sub-issues run in parallel." : "None.";
}

/** What happens to the parent, for its rail. */
function parentStatusText(split: StatusSplit): string {
  const count = split.drafts.length;
  const filed = split.children.length;
  if (split.closedAt !== null)
    return `Paws marked this issue done at ${utcClock(split.closedAt)} UTC.`;
  if (split.filedAt === null)
    return `Paws is filing and delegating ${every(count)}. This issue stopped its own work and waits for them.${filed ? ` ${filed} of ${count} filed so far.` : ""}`;
  if (filed < count)
    return `Only ${filed} of ${count} sub-issues were filed. Paws did not file the rest; this issue waits for the filed ones.`;
  if (splitTally(split).merged === count)
    return "Every sub-issue merged. Paws is completing this issue.";
  return `Paws will mark this issue done automatically when ${every(count)} merge.`;
}

function facts(rows: readonly [string, string][]): string {
  return `<dl>${rows.map(([label, value]) => `<dt>${esc(label)}</dt><dd>${value}</dd>`).join("")}</dl>`;
}

/** A sibling sub-issue in the child's rail: its identifier and title, linking to its page. */
function sideLink(split: StatusSplit, position: number): string {
  const draft = split.drafts[position];
  if (draft === undefined) return "";
  const child = childAt(split, position);
  const body = `<code class="lin-id">${esc(child?.identifier ?? `${position + 1}`)}</code><p>${esc(draft.title)}</p>`;
  const target = child ? childHref(child) : null;
  if (!target) return `<div class="issue-family-side">${body}</div>`;
  const external = target.external ? ' target="_blank" rel="noopener noreferrer"' : "";
  return `<a class="issue-family-side" href="${esc(target.href)}"${external}>${body}</a>`;
}

/**
 * The split's part of the issue rail. On a parent with an approved split: the split's details,
 * its dependencies and what happens to the parent. On a sub-issue: its parent, change limit and
 * the sub-issues it depends on or that depend on it.
 */
export function splitRail(snapshot: Pick<IssueDetailResponse, "split" | "splitParent">): string {
  const { split, splitParent } = snapshot;
  if (split !== undefined && splitFamily(split)) {
    const rows: [string, string][] = [
      ["Approved", split.status === "auto" ? "Automatically" : "By a person"],
      ["Filed", split.filedAt === null ? "Filing" : `${esc(utcClock(split.filedAt))} UTC`],
      [
        "Execution",
        split.drafts.some((draft) => draft.waitsFor.length > 0) ? "Sequential" : "Parallel",
      ],
    ];
    return `<section class="issue-family-rail" aria-label="Split details"><h2>Split details</h2>${facts(rows)}<h2>Dependencies</h2><p>${esc(dependencyText(split))}</p><h2>Parent status</h2><p>${esc(parentStatusText(split))}</p></section>`;
  }
  if (splitParent === undefined) return "";
  const parent = splitParent.path
    ? `<a href="${esc(routeHref({ view: "issues", id: splitParent.identifier }))}">${esc(splitParent.identifier)}</a>`
    : esc(splitParent.identifier);
  const parentSplit = splitParent.split;
  const draft = parentSplit?.drafts[splitParent.position];
  const rows: [string, string][] = [["Parent", parent]];
  if (draft?.sizeBudget !== undefined) rows.push(["Change limit", `${draft.sizeBudget} lines`]);
  let relations = "";
  if (parentSplit && draft) {
    const before = draft.waitsFor.filter((at) => at !== splitParent.position);
    const after = parentSplit.drafts.flatMap((entry, index) =>
      index !== splitParent.position && entry.waitsFor.includes(splitParent.position)
        ? [index]
        : [],
    );
    if (before.length)
      relations += `<h2>Depends on</h2>${before.map((at) => sideLink(parentSplit, at)).join("")}`;
    if (after.length)
      relations += `<h2>Required by</h2>${after.map((at) => sideLink(parentSplit, at)).join("")}`;
  }
  return `<section class="issue-family-rail" aria-label="Issue details"><h2>Issue details</h2>${facts(rows)}${relations}</section>`;
}

/** The link back to the parent above a sub-issue's title. */
export function subIssueBackLink(snapshot: Pick<IssueDetailResponse, "splitParent">): string {
  const parent = snapshot.splitParent;
  if (parent === undefined) return "";
  const label = `← Parent issue ${parent.identifier}`;
  return parent.path
    ? `<a class="issue-family-back" href="${esc(routeHref({ view: "issues", id: parent.identifier }))}">${esc(label)}</a>`
    : `<span class="issue-family-back">${esc(label)}</span>`;
}

/** A sub-issue's description from its split draft: problem, change, criteria, scope. */
export function subIssueSections(snapshot: Pick<IssueDetailResponse, "splitParent">): string {
  const parent = snapshot.splitParent;
  const draft = parent?.split?.drafts[parent.position];
  if (draft === undefined) return "";
  const text = (label: string, ...values: (string | undefined)[]) => {
    const shown = values.filter((value): value is string => Boolean(value));
    return shown.length
      ? `<h2>${label}</h2>${shown.map((value) => `<p>${esc(value)}</p>`).join("")}`
      : "";
  };
  const list = (label: string, values: readonly string[] | undefined) =>
    values === undefined || values.length === 0
      ? ""
      : values.length === 1 && label === "Proposed change"
        ? `<h2>${label}</h2><p>${esc(values[0]!)}</p>`
        : `<h2>${label}</h2><ul>${values.map((value) => `<li>${esc(value)}</li>`).join("")}</ul>`;
  return `<section class="issue-family-description" aria-label="Sub-issue description">${text("Issue description", draft.problem, draft.evidence)}${list("Proposed change", draft.change)}${text("Hard cases", draft.hardCases)}${list("Acceptance criteria", draft.acceptance)}${text("Out of scope", draft.leaveAlone)}${text("Other notes", draft.other)}</section>`;
}

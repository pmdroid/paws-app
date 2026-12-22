import type {
  LinkAskDecisionName,
  LinkAskKind,
  StatusBypassAsk,
  StatusLinkAsk,
  StatusQuestion,
  StatusRiskAsk,
  StatusReviewRounds,
  StatusRiskCarryOver,
  StatusSpendAsk,
} from "../contract";
import { esc } from "./format";
import {
  clearTextDrafts,
  onClearTextDrafts,
  readTextDraft,
  writeTextDraft,
  type DraftTarget,
} from "./draft-store";

/** The Needs you button for each kind. */
export const LINK_ASK_ACTIONS: Record<LinkAskKind, string> = {
  bypass: "Review bypass",
  screenshots: "Review screenshots",
  risk: "Review risk",
  question: "Answer question",
  rounds: "Answer question",
  rule: "Review rule",
  spend: "Answer question",
};

/** The card's id on the item page; Linear links to `/dashboard/issues/<id>#<anchor>`. */
export const LINK_ASK_ANCHORS: Record<LinkAskKind, string> = {
  bypass: "closeout",
  screenshots: "visual-review",
  risk: "risk",
  question: "question",
  rounds: "review-rounds",
  rule: "rule",
  spend: "spend-budget",
};

const HEADINGS: Record<LinkAskKind, string> = {
  bypass: "Closeout bypass",
  screenshots: "Visual review",
  risk: "Risk",
  question: "Question",
  rounds: "Review rounds",
  rule: "Rule break",
  spend: "Agent spend budget",
};

const NOTE_LABELS: Record<LinkAskKind, string> = {
  bypass: "Reason for the bypass, or guidance for the agent",
  screenshots: "What to change",
  risk: "Note, or what to change",
  question: "Your answer",
  rounds: "Note for the agent (optional)",
  rule: "Reason: why the rule may break, or what the agent should change",
  spend: "Note for the agent (optional)",
};

/** What a reply in Linear does for each kind, under the card. */
const LINEAR_REPLY: Record<LinkAskKind, string> = {
  bypass: "A reply in Linear only sends the agent guidance.",
  screenshots: "A reply in Linear only sends the agent guidance.",
  risk: "A reply in Linear only requests changes and never approves.",
  question: "A reply in Linear only sends the agent guidance.",
  rounds: "A reply in Linear counts as Rethink the approach, with the reply as the note.",
  rule: "A reply in Linear sends the finding back to the agent and never approves the break.",
  spend: "Choose Keep going or Stop in Linear; any other reply only sends the agent guidance.",
};

const APPROVE: Record<Exclude<LinkAskKind, "question" | "rounds" | "spend">, string> = {
  bypass: "Bypass",
  screenshots: "Accept screens",
  risk: "Approve",
  rule: "Approve",
};

export const LINK_ASK_ANSWERERS =
  "Only the person who delegated this issue or the Linear project's lead can decide.";

/** Who decides on work started in Paws with no Linear issue behind it. */
export const LINK_ASK_SOURCELESS_ANSWERERS =
  "Only the person who started this work or a workspace admin can decide.";

/** Who can decide and what a Linear reply does; work with no Linear issue has no reply. */
function answerersLine(kind: LinkAskKind, sourceless: boolean): string {
  return sourceless ? LINK_ASK_SOURCELESS_ANSWERERS : `${LINK_ASK_ANSWERERS} ${LINEAR_REPLY[kind]}`;
}

const selections = new Map<string, Set<string>>();

interface LinkAskTarget {
  itemId: string;
  sessionId: string;
  head: string;
  revision: string;
}

export interface LinkAskTargetInput {
  id: string;
  itemId: string;
  runId?: string | null;
  linkAsk?: { head?: string; kind?: string } | null;
  sessionId?: string;
  head?: string;
  kind?: string;
}

/** Which item, session, head and ask kind a painted guidance form belongs to. */
const targets = new Map<string, LinkAskTarget>();

onClearTextDrafts(() => {
  targets.clear();
});

function legacyLinkTarget(id: string, field: string): DraftTarget {
  return { form: "link-ask", itemId: "", targetId: id, field };
}

function linkAskTarget(id: string, field: string): DraftTarget | null {
  const target = targets.get(id);
  if (!target) return null;
  return {
    form: "link-ask",
    itemId: target.itemId,
    targetId: id,
    field,
    sessionId: target.sessionId,
    revision: target.revision,
    head: target.head,
  };
}

/** Notes the item, session, head and kind of a link ask a page shows with a form. */
export function rememberLinkAskTarget(input: LinkAskTargetInput): void {
  const previous = targets.get(input.id);
  const sessionId =
    input.sessionId !== undefined
      ? input.sessionId
      : input.runId
        ? input.runId
        : (previous?.sessionId ?? "");
  const head =
    input.head !== undefined
      ? input.head
      : input.linkAsk !== undefined
        ? (input.linkAsk?.head ?? "")
        : (previous?.head ?? "");
  const revision =
    input.kind !== undefined
      ? input.kind
      : input.linkAsk !== undefined
        ? (input.linkAsk?.kind ?? "")
        : (previous?.revision ?? "");
  const changed =
    previous !== undefined &&
    (previous.itemId !== input.itemId ||
      previous.sessionId !== sessionId ||
      previous.head !== head ||
      previous.revision !== revision);
  targets.set(input.id, { itemId: input.itemId, sessionId, head, revision });
  if (!changed) return;
  clearTextDrafts("link-ask", input.id);
}

function discardLinkAskButton(questionId: string, hasDraft: boolean): string {
  return hasDraft
    ? `<button class="btn" type="button" data-discard-link-ask="${esc(questionId)}">Discard draft</button>`
    : "";
}
const messages = new Map<string, string>();
const pending = new Set<string>();
/** Decisions this page sent; the card stays locked until the next refresh drops it. */
const sent = new Set<string>();
/** Decisions the server refused for this person; retrying would be refused again. */
const refused = new Set<string>();

/** What happened to a decision this page sent. */
export type LinkAskOutcome = "sent" | "refused" | "failed";

/** The kind's usual choices, for a server that does not list them. */
const USUAL_DECISIONS: Partial<Record<LinkAskKind, readonly LinkAskDecisionName[]>> = {
  question: ["answer"],
  rounds: ["rethink", "continue", "split", "stop"],
  spend: ["continue", "split", "stop"],
};

/** Whether the server takes `decision` for this ask. Split also needs the ask to offer it. */
export function linkAskOffers(ask: StatusLinkAsk, decision: LinkAskDecisionName): boolean {
  if (decision === "split") {
    const offered = ask.kind === "rounds" ? !!ask.rounds?.split : !!ask.spend?.split;
    if (!offered) return false;
  }
  return (ask.decisions ?? USUAL_DECISIONS[ask.kind] ?? []).includes(decision);
}

export interface LinkAskCardOptions {
  /** Whether the item has a Linear conversation; standalone work has none, so no Linear note. */
  linear?: boolean;
  /** Work started in Paws with no issue behind it: its starter or an admin decides. */
  sourceless?: boolean;
}

/** Whether a hash names a link ask card, such as `#risk`. */
export function linkAskAnchor(hash: string): boolean {
  return Object.values(LINK_ASK_ANCHORS).includes(hash.replace(/^#/, ""));
}

/** The card a link ask opens on the item page: what to decide, the commit, and the form. */
export function linkAskCard(question: StatusQuestion, options: LinkAskCardOptions = {}): string {
  const sourceless = options.sourceless ?? false;
  const ask = question.linkAsk;
  if (ask) rememberLinkAskTarget(question);
  if (!ask) return "";
  if (ask.kind === "bypass" && ask.bypass) return bypassCard(question, ask.bypass, sourceless);
  if (ask.kind === "risk" && ask.risk) return riskCard(question, ask.risk, sourceless);
  if (ask.kind === "rule" && ask.bypass) return ruleCard(question, ask.bypass, sourceless);
  const id = question.id;
  const disabled = linkAskLocked(id) ? ' disabled=""' : "";
  const limit = ask.kind === "rounds" || ask.kind === "spend";
  const buttons =
    ask.kind === "question"
      ? `<button class="btn primary" type="submit" name="decision" value="answer"${disabled}>Send answer</button>`
      : ask.kind === "rounds" || ask.kind === "spend"
        ? limitButtons(ask, disabled)
        : `<button class="btn primary" type="submit" name="decision" value="approve"${disabled}>${APPROVE[ask.kind]}</button><button class="btn" type="submit" name="decision" value="changes"${disabled}>${ask.kind === "bypass" ? "Send guidance" : ask.kind === "rule" ? "Send back" : "Request changes"}</button>`;
  const linear = options.linear !== false ? ` ${LINEAR_REPLY[ask.kind]}` : "";
  const heading = ask.spend
    ? spendHeading(ask.spend)
    : ask.rounds
      ? roundsHeading(ask.rounds)
      : esc(ask.title) || HEADINGS[ask.kind];
  const lead = ask.spend
    ? `<p>${spendLead(ask)}</p>`
    : ask.rounds
      ? roundsLead(ask)
      : ask.detail
        ? `<p>${esc(ask.detail)}</p>`
        : "";
  const draft = linkAskDraft(id);
  const textarea = `<textarea name="note" rows="2" maxlength="10000" aria-label="${NOTE_LABELS[ask.kind]}"${limit ? ' placeholder="Optional. The agent gets it with your choice."' : ""}>${esc(draft)}</textarea>`;
  // The limit decisions are the buttons; the optional note folds away above them, as in the mock.
  const note = limit
    ? `<details class="issue-decision-note"${draft ? " open" : ""}><summary>Add a note for the agent</summary>${textarea}</details>`
    : `<label class="field"><span>${NOTE_LABELS[ask.kind]}</span>${textarea}</label>`;
  const who = `${ask.head ? `Commit <span class="mono">${esc(ask.head.slice(0, 7))}</span>. ` : ""}${sourceless ? LINK_ASK_SOURCELESS_ANSWERERS : `${LINK_ASK_ANSWERERS}${linear}`}`;
  return `<section id="${LINK_ASK_ANCHORS[ask.kind]}" class="issue-decision link-ask" aria-labelledby="link-ask-${esc(id)}" aria-describedby="link-ask-kind-${esc(id)}" data-link-ask-kind="${ask.kind}"${ask.spend ? ` data-limits="${spendLimits(ask.spend)}"` : ""}><h2 id="link-ask-${esc(id)}">${heading}</h2><span class="sr-only" id="link-ask-kind-${esc(id)}">${ask.spend ? spendKind(ask.spend) : HEADINGS[ask.kind]}</span>${lead}${ask.rounds ? roundsFolds(ask.rounds) : ""}<form class="link-ask-form" data-link-ask="${esc(id)}">${note}<div class="row wrap issue-decision-actions">${buttons}</div><small class="issue-decision-who">${who}</small><p class="muted" role="status">${esc(messages.get(id) ?? "")}</p>${discardLinkAskButton(id, draft !== "")}</form></section>`;
}

/**
 * The limit decisions, each only when the server takes it. Spend: Keep going, Split, Stop.
 * Rounds: Allow more rounds, Rethink, Split, Stop; a recommended split leads and Allow goes last.
 * The first button is the primary one.
 */
function limitButtons(ask: StatusLinkAsk, disabled: string): string {
  const offered = (
    [
      ["continue", ask.spend ? keepGoingLabel(ask.spend) : allowRoundsLabel(ask.rounds)],
      ["rethink", "Rethink the approach"],
      ["split", "Split the issue"],
      ["stop", "Stop"],
    ] as const
  ).filter(([decision]) => linkAskOffers(ask, decision));
  const recommended = !!ask.rounds?.recommendSplit && linkAskOffers(ask, "split");
  const ordered = recommended
    ? [
        ...offered.filter(([decision]) => decision === "split"),
        ...offered.filter(([decision]) => decision === "rethink"),
        ...offered.filter(([decision]) => decision === "continue"),
        ...offered.filter(([decision]) => decision === "stop"),
      ]
    : offered;
  return ordered
    .map(
      ([decision, label], index) =>
        `<button class="btn${index === 0 ? " primary" : ""}" type="submit" name="decision" value="${decision}"${disabled}>${esc(label)}</button>`,
    )
    .join("");
}

/** "Allow 4 more rounds", or "Allow more rounds" when the policy names no number. */
function allowRoundsLabel(rounds: StatusReviewRounds | undefined): string {
  return rounds?.limit ? `Allow ${rounds.limit} more rounds` : "Allow more rounds";
}

/**
 * The "Rule break" card: each broken rule with its finding, one reason field,
 * Approve for this commit and policy, and Send back to the agent.
 */
function ruleCard(question: StatusQuestion, rules: StatusBypassAsk, sourceless: boolean): string {
  const ask = question.linkAsk!;
  const id = question.id;
  rememberLinkAskTarget(question);
  const busy = linkAskLocked(id) ? ' disabled=""' : "";
  const head = ask.head.slice(0, 7);
  const draft = linkAskDraft(id);
  const list = rules.checks
    .map(
      (rule) =>
        `<div class="bypass-check"><p><b>${esc(rule.id)}</b> <span class="tag failed">Failed</span></p>${rule.finding ? `<div class="bypass-finding">${esc(rule.finding)}</div>` : ""}</div>`,
    )
    .join("");
  return `<section id="${LINK_ASK_ANCHORS.rule}" class="card link-ask" aria-labelledby="link-ask-${esc(id)}"><div class="min-w-0"><div class="row wrap"><span class="tag now">Needs you</span><h2 id="link-ask-${esc(id)}">${HEADINGS.rule}</h2></div><p><b>${esc(ask.title)}</b></p>${ask.detail ? `<p>${esc(ask.detail)}</p>` : ""}<form class="link-ask-form" data-link-ask="${esc(id)}">${list}<label class="field"><span>${NOTE_LABELS.rule}</span><span class="muted">Required. Saved with your name in Audit history and, on Approve, in the pull request body.</span><textarea name="note" rows="3" maxlength="10000">${esc(draft)}</textarea></label><p class="muted">${answerersLine("rule", sourceless)}</p><div class="row wrap"><button class="btn primary" type="submit" name="decision" value="approve"${busy}>${APPROVE.rule}</button><button class="btn" type="submit" name="decision" value="changes"${busy}>Send back</button></div><p class="muted"><b>Approve</b> accepts the break for commit <span class="mono">${esc(head)}</span> and policy <span class="mono">${esc(shortDigest(rules.policyDigest))}</span> only; the next commit checks the rule again. <b>Send back</b> hands the finding to the agent.</p><p class="muted" role="status">${esc(messages.get(id) ?? "")}</p>${discardLinkAskButton(id, draft !== "")}</form></div></section>`;
}

function dollars(usd: number): string {
  return `$${Number.isInteger(usd) ? usd : usd.toFixed(2)}`;
}

function turnCount(count: number): string {
  return `${count} ${count === 1 ? "turn" : "turns"}`;
}

function plural(count: number, word: string): string {
  return `${count} ${count === 1 ? word : `${word}s`}`;
}

/** Which limits stopped the work: spend alone, the turn limit alone, or both. */
export function spendLimits(spend: StatusSpendAsk): "spend" | "turns" | "both" {
  if (!spend.turns) return "spend";
  return spend.underBudget ? "turns" : "both";
}

/** The kind of limit, for screen readers. */
function spendKind(spend: StatusSpendAsk): string {
  const limits = spendLimits(spend);
  return limits === "spend"
    ? HEADINGS.spend
    : limits === "turns"
      ? "Agent turn limit"
      : "Agent turn limit and spend budget";
}

/** "All 20 agent turns used", "The agent used its $25 budget" or "Both limits have been reached". */
function spendHeading(spend: StatusSpendAsk): string {
  const limits = spendLimits(spend);
  return limits === "both"
    ? "Both limits have been reached"
    : limits === "turns"
      ? `All ${spend.turns!.limit} agent turns used`
      : `The agent used its ${dollars(spend.budgetUsd)} budget`;
}

/** What Keep going adds, as the server grants it: only the limits that stopped the work. */
export function spendRaises(spend: StatusSpendAsk): string[] {
  const limits = spendLimits(spend);
  return [
    ...(spend.turns ? [turnCount(spend.turns.step)] : []),
    ...(limits === "turns" ? [] : [dollars(spend.stepUsd)]),
  ];
}

/** "Keep going (+$60)", "Keep going (+10 turns)" or "Keep going (+10 turns, +$60)". */
export function keepGoingLabel(spend: StatusSpendAsk): string {
  return `Keep going (+${spendRaises(spend).join(", +")})`;
}

/** Why Paws paused, exactly what Keep going raises, and what Split and Stop do when offered. */
function spendLead(ask: StatusLinkAsk): string {
  const spend = ask.spend!;
  const limits = spendLimits(spend);
  const budget = dollars(spend.budgetUsd);
  const raised = dollars(spend.budgetUsd + spend.stepUsd);
  const keep = !linkAskOffers(ask, "continue")
    ? ""
    : limits === "turns"
      ? ` Adding ${turnCount(spend.turns!.step)} raises the limit to ${spend.turns!.limit + spend.turns!.step} and keeps the ${budget} spend cap.`
      : limits === "spend"
        ? ` Adding ${dollars(spend.stepUsd)} raises the limit to ${raised} for this issue.`
        : ` Continuing raises the limits for this issue to ${spend.turns!.limit + spend.turns!.step} turns and ${raised}.`;
  const lead =
    limits === "turns"
      ? "Paws paused before starting another turn."
      : limits === "spend"
        ? "Paws paused before the next turn."
        : "Paws needs permission to start another turn.";
  const split = linkAskOffers(ask, "split")
    ? " Split the issue asks the agent for a split proposal instead of more work."
    : "";
  const stop = linkAskOffers(ask, "stop") ? " Stop ends the work; the branch keeps it." : "";
  return `${lead}${keep}${split}${stop}`;
}

/** "All 4 review rounds used" when the grant is spent, else "3 review rounds failed". */
function roundsHeading(rounds: StatusReviewRounds): string {
  const used = rounds.rounds.length;
  return rounds.limit !== null && used === rounds.limit
    ? `All ${plural(used, "review round")} used`
    : `${plural(used, "review round")} failed`;
}

/** The open findings, the recurring class of bug, a recommended split and what each choice does. */
function roundsLead(ask: StatusLinkAsk): string {
  const rounds = ask.rounds!;
  const open = rounds.open.length;
  const used = rounds.rounds.length;
  const recurring = recurringClass(rounds);
  const state = `${plural(open, "finding")} ${open === 1 ? "remains" : "remain"} open after ${plural(used, "independent review")}.`;
  const named = recurring ? ` The class of bug that keeps coming back is “${esc(recurring)}”.` : "";
  const choices = [
    linkAskOffers(ask, "continue")
      ? `${esc(allowRoundsLabel(rounds))} lets the agent keep fixing the open findings.`
      : "",
    linkAskOffers(ask, "rethink")
      ? "Rethink the approach restarts the agent with these findings and your note."
      : "",
    linkAskOffers(ask, "split")
      ? "Split the issue asks the agent for a split proposal instead of more fixes."
      : "",
    linkAskOffers(ask, "stop") ? "Stop ends the work; the branch keeps it." : "",
  ].filter(Boolean);
  const recommend =
    rounds.recommendSplit && linkAskOffers(ask, "split")
      ? `<p class="link-ask-recommend"><b>Recommended: split.</b> ${esc(rounds.recommendSplit)}</p>`
      : "";
  return `<p>${state}${named}${choices.length ? ` ${choices.join(" ")}` : ""}</p>${recommend}`;
}

function recurringClass(rounds: StatusReviewRounds): string | null {
  const named = rounds.bugClass;
  return named !== null && rounds.open.some((finding) => finding.bugClass === named) ? named : null;
}

/** The open findings, open, and each failed round with its commit, closed. */
function roundsFolds(rounds: StatusReviewRounds): string {
  const recurring = recurringClass(rounds);
  const count = recurring
    ? `${rounds.open.filter((finding) => finding.bugClass === recurring).length} recurring`
    : `${rounds.open.length} open`;
  const findings = rounds.open
    .map(
      (finding, index) =>
        `${index + 1}. ${esc(finding.severity)} ${esc(finding.location)}: ${esc(finding.bugClass)}`,
    )
    .join("\n");
  const history = rounds.rounds
    .map(
      (round, index) =>
        `Round ${index + 1}    ${esc(round.head.slice(0, 7))}    ${plural(round.findings, "finding")}`,
    )
    .join("\n");
  const open = findings
    ? `<details class="issue-decision-fold" open><summary>Open findings<small class="end">${count}</small></summary><pre class="review-open">${findings}</pre></details>`
    : "";
  const past = history
    ? `<details class="issue-decision-fold"><summary>Review rounds<small class="end">${plural(rounds.rounds.length, "failed round")}</small></summary><pre class="review-rounds">${history}</pre></details>`
    : "";
  return `${open}${past}`;
}

/** One row of the rail's Issue limits: what, used of configured, and whether it stopped the work. */
export interface LinkAskLimitRow {
  limit: "turns" | "spend" | "rounds" | "diff";
  label: string;
  value: string;
  reached: boolean;
}

/**
 * Used against configured for each limit the ask carries, for the rail. A spend ask always has
 * the spend row, and the turn row when the turn limit stopped the work; a rounds ask has the rounds.
 */
export function linkAskLimitRows(ask: StatusLinkAsk): LinkAskLimitRow[] {
  if (ask.spend) {
    const spend = ask.spend;
    const turns: LinkAskLimitRow[] = spend.turns
      ? [
          {
            limit: "turns",
            label: "Agent turns",
            value: `${spend.turns.count} of ${spend.turns.limit}`,
            reached: true,
          },
        ]
      : [];
    const diff: LinkAskLimitRow[] = spend.diff
      ? [
          {
            limit: "diff",
            label: "Latest diff",
            value: `${spend.diff.lines.toLocaleString("en-US")} ${spend.diff.lines === 1 ? "line" : "lines"} in ${plural(spend.diff.files, "file")}`,
            reached: false,
          },
        ]
      : [];
    return [
      ...turns,
      {
        limit: "spend",
        label: "Agent spend",
        value: `$${spend.spentUsd.toFixed(2)} of ${dollars(spend.budgetUsd)}`,
        reached: spendLimits(spend) !== "turns",
      },
      ...diff,
    ];
  }
  if (ask.rounds) {
    const used = ask.rounds.rounds.length;
    const limit = ask.rounds.limit;
    return [
      {
        limit: "rounds",
        label: "Review rounds",
        value: limit !== null && used <= limit ? `${used} of ${limit}` : `${used} failed`,
        reached: true,
      },
    ];
  }
  return [];
}

const BYPASS_MODES = [
  ["approve", "Bypass", "Bypass and re-verify"],
  ["changes", "Send guidance", "Send guidance"],
  ["stop", "Stop", "Confirm stop"],
] as const;
const bypassModes = new Map<string, string>();

export function setBypassMode(questionId: string, mode: string): void {
  bypassModes.set(questionId, mode);
}

const STATE_LABELS: Record<string, string> = {
  failed: "failed",
  exhausted: "ran out of attempts",
  independence: "needs another model",
};

/** "failed · attempt 2", for a failed check's fold. */
function checkState(check: StatusBypassAsk["checks"][number]): string {
  return `${STATE_LABELS[check.state] ?? check.state}${check.attempt === null ? "" : ` · attempt ${check.attempt}`}`;
}

/** A failed check's log, open, with the check and its state on the fold. */
function bypassLog(id: string, check: StatusBypassAsk["checks"][number]): string {
  const finding = check.finding.trimEnd();
  const summary = `<summary><span class="mono">${esc(check.id)}</span><small class="end">${esc(checkState(check))}</small></summary>`;
  return `<details class="issue-failure" id="bypass-log-${esc(id)}-${esc(check.id)}" open>${summary}${finding.trim() ? `<pre>${esc(finding)}</pre>` : '<p class="muted">The check left no output.</p>'}</details>`;
}

function bypassCard(
  question: StatusQuestion,
  bypass: StatusBypassAsk,
  sourceless: boolean,
): string {
  const ask = question.linkAsk!;
  const id = question.id;
  rememberLinkAskTarget(question);
  const busy = linkAskLocked(id) ? ' disabled=""' : "";
  const reasonDraft = bypassReason(id, "");
  const guidanceDraft = linkAskDraft(id);
  const head = `<span class="mono">${esc(ask.head.slice(0, 7))}</span>`;
  const mode = bypassModes.get(id) ?? "approve";
  const single = bypass.checks.length === 1 ? bypass.checks[0] : undefined;
  const chosen = selectedChecks(id, bypass);
  const title = single
    ? `<span class="mono">${esc(single.id)}</span> ${esc(STATE_LABELS[single.state] ?? single.state)}${single.attempt === null ? "" : ` · attempt ${single.attempt}`}`
    : `${bypass.checks.length} failed checks`;
  const logs = bypass.checks.map((check) => bypassLog(id, check)).join("");
  const passed = bypass.passed.length
    ? `<p class="decision-meta" title="${esc(bypass.passed.join(", "))}">${bypass.passed.length} other ${bypass.passed.length === 1 ? "check" : "checks"} passed</p>`
    : "";
  const picker = BYPASS_MODES.map(
    ([value, label]) =>
      `<label class="decision-chip"><input type="radio" name="bypass-mode" value="${value}"${mode === value ? ' checked=""' : ""}${busy}><span>${label}</span></label>`,
  ).join("");
  const checks = single
    ? `<input type="hidden" name="check" value="${esc(single.id)}">`
    : `<fieldset class="decision-picker"><legend class="sr-only">Checks to bypass</legend>${bypass.checks
        .map(
          (check) =>
            `<label class="decision-chip"><input type="checkbox" name="check" value="${esc(check.id)}"${chosen.has(check.id) ? ' checked=""' : ""}${busy}><span class="mono">${esc(check.id)}</span></label>`,
        )
        .join("")}</fieldset>`;
  const help = answerersLine("bypass", sourceless);
  const reasonLabel = single ? `Why bypass ${esc(single.id)}?` : "Why bypass the selected checks?";
  const panels = BYPASS_MODES.map(([value, , button]) => {
    const field =
      value === "approve"
        ? `${checks}<label class="decision-field"><span>${reasonLabel}</span><textarea id="bypass-reason-${esc(id)}" name="reason" rows="3" maxlength="10000" aria-required="true" placeholder="Required. Saved with your name in Audit history and the pull request body.">${esc(reasonDraft)}</textarea></label>`
        : value === "changes"
          ? `<label class="decision-field"><span>Guidance for the agent</span><textarea id="bypass-guidance-${esc(id)}" name="note" rows="3" maxlength="10000">${esc(guidanceDraft)}</textarea></label>`
          : `<p>Stop this item and keep its branch?</p>`;
    const scope =
      value === "approve"
        ? ` The bypass covers commit ${head} and policy <span class="mono">${esc(shortDigest(bypass.policyDigest))}</span> only. A new commit runs every check again.`
        : "";
    const action =
      value === "stop"
        ? `type="button" data-link-ask-stop="${esc(question.itemId)}"`
        : `type="submit" name="decision" value="${value}"`;
    const disabled = value === "approve" && chosen.size === 0 ? ' disabled=""' : busy;
    return `<div class="decision-panel" data-mode="${value}">${field}<p class="decision-meta">${help}${scope}</p><button class="btn primary decision-submit" ${action}${disabled}>${button}</button></div>`;
  }).join("");
  return `<section id="closeout" class="issue-line-section closeout-decision" aria-labelledby="link-ask-${esc(id)}"><h2 id="link-ask-${esc(id)}">Closeout decision <span class="decision-meta">${title} · ${head}</span></h2>${logs}${passed}<form id="bypass-${esc(id)}" class="decision-form" data-link-ask="${esc(id)}" data-bypass="${esc(ask.head)}"><fieldset class="decision-picker"><legend class="sr-only">Closeout action</legend>${picker}</fieldset>${panels}<p class="decision-meta" role="status">${esc(messages.get(id) ?? "")}</p>${discardLinkAskButton(id, reasonDraft !== "" || guidanceDraft !== "")}</form></section>`;
}

/** "Approve 7f65200". */
export function riskApproveLabel(head: string): string {
  return `Approve ${head.slice(0, 7)}`;
}

/**
 * The Risk card: the high-risk paths the head changes, Closeout's summary and the review
 * findings; approve the head, request changes with a note, or stop with the pull request open.
 */
function riskCard(question: StatusQuestion, risk: StatusRiskAsk, sourceless: boolean): string {
  const ask = question.linkAsk!;
  const id = question.id;
  rememberLinkAskTarget(question);
  const draft = linkAskDraft(id);
  const busy = linkAskLocked(id) ? ' disabled=""' : "";
  const head = ask.head.slice(0, 7);
  const changedLabel = risk.since
    ? `High-risk paths the fix changed since the approved <span class="mono">${esc(risk.since.slice(0, 7))}</span>:`
    : "High-risk paths changed:";
  const paths = risk.paths.length
    ? `<p>${changedLabel}</p><ul class="risk-paths">${risk.paths.map((path) => `<li>${esc(path)}</li>`).join("")}</ul>`
    : ask.detail
      ? `<p>${esc(ask.detail)}</p>`
      : "";
  const summary = risk.summary.trim() ? `<h3>Closeout</h3><p>${esc(risk.summary.trim())}</p>` : "";
  const findings = risk.findings.length
    ? `<h3>Review findings</h3>${risk.findings.map((entry) => `<div class="bypass-finding"><b>${esc(entry.id)}</b> ${esc(entry.finding)}</div>`).join("")}`
    : "";
  return `<section id="risk" class="card link-ask" aria-labelledby="link-ask-${esc(id)}"><div class="min-w-0"><div class="row wrap"><span class="tag now">Needs you</span><h2 id="link-ask-${esc(id)}">Risk</h2></div><p><b>${esc(ask.title)}</b></p>${paths}${summary}${findings}<form class="link-ask-form" data-link-ask="${esc(id)}"><label class="field"><span>${NOTE_LABELS.risk}</span><span class="muted">Required to request changes; the agent gets it.</span><textarea name="note" rows="3" maxlength="10000">${esc(draft)}</textarea></label><p class="muted">${answerersLine("risk", sourceless)}</p><div class="row wrap"><button class="btn primary" type="submit" name="decision" value="approve"${busy}>${esc(riskApproveLabel(ask.head))}</button><button class="btn" type="submit" name="decision" value="changes"${busy}>Request changes</button><details><summary class="btn">Stop</summary><p>Stop this item? The pull request stays open.</p><button class="btn" type="submit" name="decision" value="stop"${busy}>Confirm stop</button></details></div><p class="muted">The approval covers commit <span class="mono">${esc(head)}</span>. A later fix keeps it when it changes no high-risk path, and a rebase onto main keeps it when the patch is the same.</p><p class="muted" role="status">${esc(messages.get(id) ?? "")}</p>${discardLinkAskButton(id, draft !== "")}</form></div></section>`;
}

/**
 * The Risk card once a fix kept the approval: the approved head, the head that kept it, and the
 * files the fix changed, none of them high-risk.
 */
export function riskCarryOverCard(carried: StatusRiskCarryOver): string {
  const files = carried.changed.length
    ? `<p>The fix changed:</p><ul class="risk-paths">${carried.changed.map((path) => `<li>${esc(path)}</li>`).join("")}</ul>`
    : "";
  return `<section id="risk" class="card" aria-labelledby="risk-carry-over"><div class="min-w-0"><div class="row wrap"><span class="tag passed">Approved</span><h2 id="risk-carry-over">Risk</h2></div><p>The approval of <span class="mono">${esc(carried.approvedHead.slice(0, 7))}</span> carried over to <span class="mono">${esc(carried.head.slice(0, 7))}</span>: none of the files the fix changed since then is a high-risk path.</p>${files}</div></section>`;
}

function shortDigest(digest: string): string {
  return digest ? digest.replace(/^(sha256:[0-9a-f]{7})[0-9a-f]*$/, "$1") : "unavailable";
}

/** What a person ticked; a single failed check starts ticked. */
function selectedChecks(questionId: string, bypass: StatusBypassAsk): Set<string> {
  const chosen = selections.get(questionId);
  if (chosen) return chosen;
  return new Set(bypass.checks.length === 1 ? [bypass.checks[0]!.id] : []);
}

/** Keeps which checks a person ticked across repaints. */
export function setBypassSelection(questionId: string, checks: readonly string[]): void {
  selections.set(questionId, new Set(checks));
}

/** Keeps the reason a person typed for one check across repaints. */
export function setBypassReason(questionId: string, checkId: string, reason: string | null): void {
  const field = `check:${checkId}`;
  const target = linkAskTarget(questionId, field);
  const legacy = legacyLinkTarget(questionId, field);
  if (reason === null || reason === "") {
    if (target) writeTextDraft(target, null);
    writeTextDraft(legacy, null);
  } else if (target) {
    writeTextDraft(target, reason);
    writeTextDraft(legacy, null);
  } else writeTextDraft(legacy, reason);
}

/** The reason a person typed for one check, kept across repaints. */
export function bypassReason(questionId: string, checkId: string): string {
  const field = `check:${checkId}`;
  const target = linkAskTarget(questionId, field);
  const legacy = legacyLinkTarget(questionId, field);
  if (!target) return readTextDraft(legacy);
  const scoped = readTextDraft(target);
  if (scoped !== "") return scoped;
  const unbound = readTextDraft(legacy);
  if (unbound === "") return "";
  writeTextDraft(target, unbound);
  writeTextDraft(legacy, null);
  return unbound;
}

/** Keeps what a person typed across repaints. */
export function setLinkAskDraft(questionId: string, note: string | null): void {
  const target = linkAskTarget(questionId, "note");
  if (note === null) {
    clearTextDrafts("link-ask", questionId, target?.itemId);
    selections.delete(questionId);
    bypassModes.delete(questionId);
    return;
  }
  const legacy = legacyLinkTarget(questionId, "note");
  if (target) {
    writeTextDraft(target, note);
    writeTextDraft(legacy, null);
  } else writeTextDraft(legacy, note);
}

/** The status line under the form; `pending` disables its buttons. */
export function setLinkAskStatus(
  questionId: string,
  message: string,
  busy: boolean,
  outcome?: LinkAskOutcome,
): void {
  messages.set(questionId, message);
  if (busy) pending.add(questionId);
  else pending.delete(questionId);
  if (outcome === "sent") sent.add(questionId);
  if (outcome === "refused") refused.add(questionId);
}

/** Whether the card's buttons stay disabled: sending, sent, or refused for this person. */
export function linkAskLocked(questionId: string): boolean {
  return pending.has(questionId) || sent.has(questionId) || refused.has(questionId);
}

/** Whether this page sent the decision, so a card that leaves was not closed elsewhere. */
export function linkAskSent(questionId: string): boolean {
  return sent.has(questionId);
}

export function linkAskDraft(questionId: string): string {
  const target = linkAskTarget(questionId, "note");
  const legacy = legacyLinkTarget(questionId, "note");
  if (!target) return readTextDraft(legacy);
  const scoped = readTextDraft(target);
  if (scoped !== "") return scoped;
  const unbound = readTextDraft(legacy);
  if (unbound === "") return "";
  writeTextDraft(target, unbound);
  writeTextDraft(legacy, null);
  return unbound;
}

export function linkAskMessage(questionId: string): string {
  return messages.get(questionId) ?? "";
}

export function linkAskPending(questionId: string): boolean {
  return pending.has(questionId);
}

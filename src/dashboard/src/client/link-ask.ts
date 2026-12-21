import type {
  LinkAskDecisionName,
  LinkAskKind,
  StatusBypassAsk,
  StatusLinkAsk,
  StatusQuestion,
  StatusRiskAsk,
  StatusRiskCarryOver,
  StatusSpendAsk,
} from "../contract";
import { esc } from "./format";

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

const drafts = new Map<string, string>();
const selections = new Map<string, Set<string>>();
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
  if (!ask) return "";
  if (ask.kind === "bypass" && ask.bypass) return bypassCard(question, ask.bypass, sourceless);
  if (ask.kind === "risk" && ask.risk) return riskCard(question, ask.risk, sourceless);
  if (ask.kind === "rule" && ask.bypass) return ruleCard(question, ask.bypass, sourceless);
  const id = question.id;
  const disabled = linkAskLocked(id) ? ' disabled=""' : "";
  const buttons =
    ask.kind === "question"
      ? `<button class="btn primary" type="submit" name="decision" value="answer"${disabled}>Send answer</button>`
      : ask.kind === "rounds" || ask.kind === "spend"
        ? limitButtons(ask, disabled)
        : `<button class="btn primary" type="submit" name="decision" value="approve"${disabled}>${APPROVE[ask.kind]}</button><button class="btn" type="submit" name="decision" value="changes"${disabled}>${ask.kind === "bypass" ? "Send guidance" : ask.kind === "rule" ? "Send back" : "Request changes"}</button>`;
  const linear = options.linear !== false ? ` ${LINEAR_REPLY[ask.kind]}` : "";
  const heading = ask.spend ? spendHeading(ask.spend) : HEADINGS[ask.kind];
  return `<section id="${LINK_ASK_ANCHORS[ask.kind]}" class="closeout-result blocked link-ask" aria-labelledby="link-ask-${esc(id)}" data-link-ask-kind="${ask.kind}"${ask.spend ? ` data-limits="${spendLimits(ask.spend)}"` : ""}><div class="min-w-0"><h2 id="link-ask-${esc(id)}">${heading}</h2><p><b>${esc(ask.title)}</b></p>${ask.detail ? `<p>${esc(ask.detail)}</p>` : ""}${ask.rounds ? reviewRounds(ask) : ""}${ask.spend ? spendBudget(ask) : ""}<p class="muted">${ask.head ? `Commit <span class="mono">${esc(ask.head.slice(0, 7))}</span>. ` : ""}${sourceless ? LINK_ASK_SOURCELESS_ANSWERERS : `${LINK_ASK_ANSWERERS}${linear}`}</p><form class="link-ask-form" data-link-ask="${esc(id)}"><label class="field"><span>${NOTE_LABELS[ask.kind]}</span><textarea name="note" rows="3" maxlength="10000">${esc(drafts.get(id) ?? "")}</textarea></label><div class="row wrap">${buttons}</div><p class="muted" role="status">${esc(messages.get(id) ?? "")}</p></form></div></section>`;
}

/**
 * Keep going, Rethink, Split and Stop for a spent limit or exhausted review rounds, each only when
 * the server takes it. A recommended split leads; otherwise Rethink leads the rounds and Keep
 * going leads the limits.
 */
function limitButtons(ask: StatusLinkAsk, disabled: string): string {
  const button = (decision: LinkAskDecisionName, label: string, primary: boolean) =>
    linkAskOffers(ask, decision)
      ? `<button class="btn${primary ? " primary" : ""}" type="submit" name="decision" value="${decision}"${disabled}>${esc(label)}</button>`
      : "";
  const keepGoing = ask.spend ? keepGoingLabel(ask.spend) : "Keep going";
  if (ask.kind === "spend")
    return [
      button("continue", keepGoing, true),
      button("split", "Split the issue", false),
      button("stop", "Stop", false),
    ].join("");
  const recommended = !!ask.rounds?.recommendSplit && linkAskOffers(ask, "split");
  const rethinkLeads = !recommended && linkAskOffers(ask, "rethink");
  return [
    recommended ? button("split", "Split the issue", true) : "",
    button("rethink", "Rethink the approach", rethinkLeads),
    button("continue", "Keep going", !recommended && !rethinkLeads),
    recommended ? "" : button("split", "Split the issue", false),
    button("stop", "Stop", false),
  ].join("");
}

/**
 * The "Rule break" card: each broken rule with its finding, one reason field,
 * Approve for this commit and policy, and Send back to the agent.
 */
function ruleCard(question: StatusQuestion, rules: StatusBypassAsk, sourceless: boolean): string {
  const ask = question.linkAsk!;
  const id = question.id;
  const busy = linkAskLocked(id) ? ' disabled=""' : "";
  const head = ask.head.slice(0, 7);
  const list = rules.checks
    .map(
      (rule) =>
        `<div class="bypass-check"><p><b>${esc(rule.id)}</b> <span class="tag failed">Failed</span></p>${rule.finding ? `<div class="bypass-finding">${esc(rule.finding)}</div>` : ""}</div>`,
    )
    .join("");
  return `<section id="${LINK_ASK_ANCHORS.rule}" class="card link-ask" aria-labelledby="link-ask-${esc(id)}"><div class="min-w-0"><div class="row wrap"><span class="tag now">Needs you</span><h2 id="link-ask-${esc(id)}">${HEADINGS.rule}</h2></div><p><b>${esc(ask.title)}</b></p>${ask.detail ? `<p>${esc(ask.detail)}</p>` : ""}<form class="link-ask-form" data-link-ask="${esc(id)}">${list}<label class="field"><span>${NOTE_LABELS.rule}</span><span class="muted">Required. Saved with your name in Audit history and, on Approve, in the pull request body.</span><textarea name="note" rows="3" maxlength="10000">${esc(drafts.get(id) ?? "")}</textarea></label><p class="muted">${answerersLine("rule", sourceless)}</p><div class="row wrap"><button class="btn primary" type="submit" name="decision" value="approve"${busy}>${APPROVE.rule}</button><button class="btn" type="submit" name="decision" value="changes"${busy}>Send back</button></div><p class="muted"><b>Approve</b> accepts the break for commit <span class="mono">${esc(head)}</span> and policy <span class="mono">${esc(shortDigest(rules.policyDigest))}</span> only; the next commit checks the rule again. <b>Send back</b> hands the finding to the agent.</p><p class="muted" role="status">${esc(messages.get(id) ?? "")}</p></form></div></section>`;
}

function dollars(usd: number): string {
  return `$${Number.isInteger(usd) ? usd : usd.toFixed(2)}`;
}

function turnCount(count: number): string {
  return `${count} ${count === 1 ? "turn" : "turns"}`;
}

/** Which limits stopped the work: spend alone, the turn limit alone, or both. */
export function spendLimits(spend: StatusSpendAsk): "spend" | "turns" | "both" {
  if (!spend.turns) return "spend";
  return spend.underBudget ? "turns" : "both";
}

function spendHeading(spend: StatusSpendAsk): string {
  const limits = spendLimits(spend);
  return limits === "spend"
    ? HEADINGS.spend
    : limits === "turns"
      ? "Agent turn limit"
      : "Agent turn limit and spend budget";
}

/** What Keep going adds, as the server grants it: only the limits that stopped the work. */
export function spendRaises(spend: StatusSpendAsk): string[] {
  const limits = spendLimits(spend);
  return [
    ...(limits === "turns" ? [] : [dollars(spend.stepUsd)]),
    ...(spend.turns ? [turnCount(spend.turns.step)] : []),
  ];
}

/** "Keep going (+$60)", "Keep going (+10 turns)" or "Keep going (+$60, +10 turns)". */
export function keepGoingLabel(spend: StatusSpendAsk): string {
  return `Keep going (+${spendRaises(spend).join(", +")})`;
}

/** Used against configured for each limit, and exactly what each choice authorizes. */
function spendBudget(ask: StatusLinkAsk): string {
  const spend = ask.spend!;
  const limits = spendLimits(spend);
  const raisesSpend = limits !== "turns";
  const runs = `${spend.runs} ${spend.runs === 1 ? "run" : "runs"}`;
  const spendRow = `<div data-limit="spend"${raisesSpend ? ' data-reached=""' : ""}><dt>Agent spend</dt><dd><span class="tabular-nums">${dollars(spend.spentUsd)}</span> of a <span class="tabular-nums">${dollars(spend.budgetUsd)}</span> budget across ${runs}${raisesSpend ? " · limit reached" : " · under budget"}</dd></div>`;
  const turnsRow = spend.turns
    ? `<div data-limit="turns" data-reached=""><dt>Agent turns</dt><dd><span class="tabular-nums">${spend.turns.count}</span> of <span class="tabular-nums">${spend.turns.limit}</span> turns · limit reached</dd></div>`
    : "";
  const diff = spend.diff
    ? `<div data-limit="diff"><dt>Latest diff</dt><dd>${spend.diff.lines.toLocaleString("en-US")} ${spend.diff.lines === 1 ? "line" : "lines"} in ${spend.diff.files} ${spend.diff.files === 1 ? "file" : "files"}</dd></div>`
    : "";
  const raises = [
    ...(raisesSpend
      ? [
          `the spend budget by ${dollars(spend.stepUsd)} to ${dollars(spend.budgetUsd + spend.stepUsd)}`,
        ]
      : []),
    ...(spend.turns
      ? [
          `the turn limit by ${turnCount(spend.turns.step)} to ${spend.turns.limit + spend.turns.step}`,
        ]
      : []),
  ];
  const unchanged =
    limits === "turns" ? ` The spend budget stays ${dollars(spend.budgetUsd)}.` : "";
  const keep = linkAskOffers(ask, "continue")
    ? `<b>Keep going</b> raises ${raises.join(" and ")}.${unchanged}`
    : "";
  const split = linkAskOffers(ask, "split")
    ? " <b>Split the issue</b> asks the agent for a split proposal instead of more work."
    : "";
  const stop = linkAskOffers(ask, "stop") ? " <b>Stop</b> ends the work; the branch keeps it." : "";
  return `<dl class="link-ask-limits">${spendRow}${turnsRow}${diff}</dl><p class="muted">${keep}${split}${stop}</p>`;
}

/** Each round with its commit and finding count, the findings still open, and what each choice does. */
function reviewRounds(ask: StatusLinkAsk): string {
  const rounds = ask.rounds!;
  const list = rounds.rounds
    .map(
      (round, index) =>
        `<li>Round ${index + 1}: <span class="mono">${esc(round.head.slice(0, 7))}</span>, ${round.findings} ${round.findings === 1 ? "finding" : "findings"}</li>`,
    )
    .join("");
  const open = rounds.open
    .map(
      (finding) =>
        `<li><b>${esc(finding.severity)}</b> <span class="mono">${esc(finding.location)}</span>: ${esc(finding.bugClass)}</li>`,
    )
    .join("");
  const more = rounds.limit === null ? "more rounds" : `${rounds.limit} more rounds`;
  const used = rounds.rounds.length;
  const limits = `<dl class="link-ask-limits"><div data-limit="rounds" data-reached=""><dt>Review rounds</dt><dd><span class="tabular-nums">${used}</span> failed${rounds.limit === null ? "" : ` · <span class="tabular-nums">${rounds.limit}</span> allowed per grant`} · limit reached</dd></div>${rounds.bugClass ? `<div data-limit="recurring"><dt>Recurring finding</dt><dd>${esc(rounds.bugClass)}</dd></div>` : ""}</dl>`;
  const recommend =
    rounds.recommendSplit && linkAskOffers(ask, "split")
      ? `<p class="link-ask-recommend"><b>Recommended: split.</b> ${esc(rounds.recommendSplit)}</p>`
      : "";
  const choices = [
    linkAskOffers(ask, "rethink")
      ? "<b>Rethink the approach</b> restarts the agent with these findings and your note."
      : "",
    linkAskOffers(ask, "continue") ? `<b>Keep going</b> allows ${esc(more)}.` : "",
    linkAskOffers(ask, "split")
      ? "<b>Split the issue</b> asks the agent for a split proposal instead of more fixes."
      : "",
    linkAskOffers(ask, "stop") ? "<b>Stop</b> ends the work; the branch keeps it." : "",
  ].filter(Boolean);
  return `${limits}<h3>Rounds</h3><ol class="review-rounds">${list}</ol>${open ? `<h3>Still open</h3><ul class="review-open">${open}</ul>` : ""}${recommend}<p class="muted">${choices.join(" ")}</p>`;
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

function bypassLog(id: string, check: StatusBypassAsk["checks"][number]): string {
  if (!check.finding.trim()) return "";
  const lines = check.finding.trimEnd().split("\n");
  return `<div class="decision-log"><pre class="decision-log-tail">${esc(lines.slice(-3).join("\n"))}</pre><details id="bypass-log-${esc(id)}-${esc(check.id)}"><summary ><span class="decision-show-log">Show full log</span><span class="decision-hide-log">Hide full log</span></summary><pre>${esc(check.finding)}</pre></details></div>`;
}

function bypassCard(
  question: StatusQuestion,
  bypass: StatusBypassAsk,
  sourceless: boolean,
): string {
  const ask = question.linkAsk!;
  const id = question.id;
  const busy = linkAskLocked(id) ? ' disabled=""' : "";
  const head = `<span class="mono">${esc(ask.head.slice(0, 7))}</span>`;
  const mode = bypassModes.get(id) ?? "approve";
  const single = bypass.checks.length === 1 ? bypass.checks[0] : undefined;
  const chosen = selectedChecks(id, bypass);
  const title = single
    ? `<span class="mono">${esc(single.id)}</span> ${esc(STATE_LABELS[single.state] ?? single.state)}${single.attempt === null ? "" : ` · attempt ${single.attempt}`}`
    : `${bypass.checks.length} failed checks`;
  const logs = single
    ? bypassLog(id, single)
    : bypass.checks
        .map(
          (check) =>
            `<div><h3><span class="mono">${esc(check.id)}</span> ${esc(STATE_LABELS[check.state] ?? check.state)}${check.attempt === null ? "" : ` · attempt ${check.attempt}`}</h3>${bypassLog(id, check)}</div>`,
        )
        .join("");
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
        ? `${checks}<label class="decision-field"><span>${reasonLabel}</span><textarea id="bypass-reason-${esc(id)}" name="reason" rows="3" maxlength="10000" aria-required="true" placeholder="Required. Saved with your name in Audit history and the pull request body.">${esc(bypassReason(id, ""))}</textarea></label>`
        : value === "changes"
          ? `<label class="decision-field"><span>Guidance for the agent</span><textarea id="bypass-guidance-${esc(id)}" name="note" rows="3" maxlength="10000">${esc(drafts.get(id) ?? "")}</textarea></label>`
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
  return `<section id="closeout" class="issue-line-section closeout-decision" aria-labelledby="link-ask-${esc(id)}"><h2 id="link-ask-${esc(id)}">Closeout decision <span class="decision-meta">${title} · ${head}</span></h2>${logs}${passed}<form id="bypass-${esc(id)}" class="decision-form" data-link-ask="${esc(id)}" data-bypass="${esc(ask.head)}"><fieldset class="decision-picker"><legend class="sr-only">Closeout action</legend>${picker}</fieldset>${panels}<p class="decision-meta" role="status">${esc(messages.get(id) ?? "")}</p></form></section>`;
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
  return `<section id="risk" class="card link-ask" aria-labelledby="link-ask-${esc(id)}"><div class="min-w-0"><div class="row wrap"><span class="tag now">Needs you</span><h2 id="link-ask-${esc(id)}">Risk</h2></div><p><b>${esc(ask.title)}</b></p>${paths}${summary}${findings}<form class="link-ask-form" data-link-ask="${esc(id)}"><label class="field"><span>${NOTE_LABELS.risk}</span><span class="muted">Required to request changes; the agent gets it.</span><textarea name="note" rows="3" maxlength="10000">${esc(drafts.get(id) ?? "")}</textarea></label><p class="muted">${answerersLine("risk", sourceless)}</p><div class="row wrap"><button class="btn primary" type="submit" name="decision" value="approve"${busy}>${esc(riskApproveLabel(ask.head))}</button><button class="btn" type="submit" name="decision" value="changes"${busy}>Request changes</button><details><summary class="btn">Stop</summary><p>Stop this item? The pull request stays open.</p><button class="btn" type="submit" name="decision" value="stop"${busy}>Confirm stop</button></details></div><p class="muted">The approval covers commit <span class="mono">${esc(head)}</span>. A later fix keeps it when it changes no high-risk path, and a rebase onto main keeps it when the patch is the same.</p><p class="muted" role="status">${esc(messages.get(id) ?? "")}</p></form></div></section>`;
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
  if (reason === null) drafts.delete(`${questionId}:${checkId}`);
  else drafts.set(`${questionId}:${checkId}`, reason);
}

/** The reason a person typed for one check, kept across repaints. */
export function bypassReason(questionId: string, checkId: string): string {
  return drafts.get(`${questionId}:${checkId}`) ?? "";
}

/** Keeps what a person typed across repaints. */
export function setLinkAskDraft(questionId: string, note: string | null): void {
  if (note === null) {
    drafts.delete(questionId);
    selections.delete(questionId);
    bypassModes.delete(questionId);
    for (const key of [...drafts.keys()]) if (key.startsWith(`${questionId}:`)) drafts.delete(key);
  } else drafts.set(questionId, note);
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
  return drafts.get(questionId) ?? "";
}

export function linkAskMessage(questionId: string): string {
  return messages.get(questionId) ?? "";
}

export function linkAskPending(questionId: string): boolean {
  return pending.has(questionId);
}

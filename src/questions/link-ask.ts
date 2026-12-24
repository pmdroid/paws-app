import {
  enqueueOutboxOnceSteps,
  getLinkAskSteps,
  getWorkItemSteps,
  insertLinkAskSteps,
  type Q,
  type Steps,
  type LinkAsk,
  type LinkAskDecision,
  type LinkAskKind,
  type LinkAskRounds,
  type LinkAskSpend,
} from "../db";
import { askSteps as askQuestionSteps, type QuestionAsker } from "./lifecycle";
import { getQuestionSteps, type StoredQuestion } from "./store";
import { pawsOnlySession } from "./answer-route";

export const LINK_ASK_ACTIONS: Record<LinkAskKind, string> = {
  bypass: "Review bypass",
  screenshots: "Review screenshots",
  risk: "Review risk",
  question: "Answer question",
  rounds: "Answer question",
  rule: "Review rule",
  spend: "Answer question",
};

export const LINK_ASK_ANCHORS: Record<LinkAskKind, string> = {
  bypass: "closeout",
  screenshots: "visual-review",
  risk: "risk",
  question: "question",
  rounds: "review-rounds",
  rule: "rule",
  spend: "spend-budget",
};

export const LINK_ASK_REPLY = "Choose an option above, or reply to send the agent guidance.";

type LinkAskChoice = {
  label: string;
  decision: LinkAskDecision;
  checks?: readonly string[];
};

export function linkAskChoices(
  kind: LinkAskKind,
  head: string,
  checks: readonly string[] = [],
  rounds?: Pick<LinkAskRounds, "split" | "recommendSplit"> | null,
  spend?: LinkAskSpend | null,
): LinkAskChoice[] {
  const commit = shortCommit(head);
  const changes = { label: "Request changes", decision: "changes" } as const;
  const sendBack = { label: "Send back to the agent", decision: "changes" } as const;
  const stop = { label: "Stop", decision: "stop" } as const;
  switch (kind) {
    case "risk":
      return [{ label: `Approve ${commit}`, decision: "approve" }, changes, stop];
    case "screenshots":
      return [{ label: `Accept the screens of ${commit}`, decision: "approve" }, changes, stop];
    case "bypass":
      return [
        ...[...checks]
          .sort()
          .filter((id) => [...`Bypass ${id} on ${commit}`].length <= 80)
          .slice(0, 5)
          .map((id) => ({
            label: `Bypass ${id} on ${commit}`,
            decision: "approve" as const,
            checks: [id],
          })),
        ...(checks.length >= 2
          ? [
              {
                label: `Bypass all failed checks on ${commit}`,
                decision: "approve" as const,
                checks,
              },
            ]
          : []),
        sendBack,
        stop,
      ];
    case "rule":
      return [
        { label: `Approve the rule break on ${commit}`, decision: "approve" },
        sendBack,
        stop,
      ];
    case "rounds": {
      const split = rounds?.split ? [{ label: "Split the issue", decision: "split" as const }] : [];
      const recommended = split.length > 0 && rounds?.recommendSplit;
      return [
        ...(recommended ? split : []),
        { label: "Allow more rounds", decision: "continue" },
        { label: "Rethink the approach", decision: "rethink" },
        ...(recommended ? [] : split),
        stop,
      ];
    }
    case "question":
      return [stop];
    case "spend":
      return [
        {
          label: `Keep going (+${spend ? raises(spend).join(", +") : "$0"})`,
          decision: "continue",
        },
        ...(spend?.split ? [{ label: "Split the issue", decision: "split" as const }] : []),
        stop,
      ];
  }
}

function dollars(usd: number): string {
  return `$${Number.isInteger(usd) ? usd : usd.toFixed(2)}`;
}

function turnCount(count: number, more = ""): string {
  return `${count}${more} ${count === 1 ? "turn" : "turns"}`;
}

function raises(spend: LinkAskSpend, more = false): string[] {
  const usd = `${dollars(spend.stepUsd)}${more ? " more agent spend" : ""}`;
  return [
    ...(spend.underBudget ? [] : [usd]),
    ...(spend.turns ? [turnCount(spend.turns.step, more ? " more agent" : "")] : []),
  ];
}

function spendTitle(spend: LinkAskSpend): string {
  if (!spend.turns) return linkAskTitle("spend", "");
  return `This item reached its agent turn limit${spend.underBudget ? "" : " and spend budget"}.`;
}

function spendDetail(spend: LinkAskSpend): string {
  const turns = spend.turns
    ? `It had ${turnCount(spend.turns.count, " agent")}; the limit is ${spend.turns.limit}. `
    : "";
  const budget =
    spend.turns && !spend.underBudget ? `, at its ${dollars(spend.budgetUsd)} budget` : "";
  const diff = spend.diff
    ? ` The latest Closeout diff is ${spend.diff.lines.toLocaleString("en-US")} ${spend.diff.lines === 1 ? "line" : "lines"} in ${spend.diff.files} ${spend.diff.files === 1 ? "file" : "files"}.`
    : "";
  return `${turns}Agent spend so far is ${dollars(spend.spentUsd)} across ${spend.runs} ${spend.runs === 1 ? "run" : "runs"}${budget}.${diff} Paws starts no new agent turn until you keep going (+${raises(spend).join(", +")})${spend.split ? ", split the issue," : ""} or stop.`;
}

export const LINK_ASK_REMINDER_MS = 24 * 60 * 60 * 1000;

export function linkAskTitle(kind: LinkAskKind, head: string): string {
  const commit = shortCommit(head);
  switch (kind) {
    case "bypass":
      return `Closeout needs your decision on ${commit}.`;
    case "screenshots":
      return `The screens of ${commit} need your visual review.`;
    case "risk":
      return `High-risk changes in ${commit} need your approval.`;
    case "question":
      return `Paws needs your answer on ${commit}.`;
    case "rounds":
      return `Review rounds ran out on ${commit}.`;
    case "rule":
      return `A rule broke on ${commit} and needs your decision.`;
    case "spend":
      return "This item reached its agent spend budget.";
  }
}

export function linkAskBody(input: { title: string; detail: string; link: string }): string {
  return [
    `**${input.title}**${input.detail.trim() ? `\n${input.detail.trim()}` : ""}`,
    ...(input.link ? [`Decide in Paws: ${input.link}`] : []),
    LINK_ASK_REPLY,
  ].join("\n\n");
}

export function linkAskReminderBody(ask: LinkAsk): string {
  return [
    `**Still waiting for your decision${ask.headCommit ? ` on ${shortCommit(ask.headCommit)}` : ""}.**`,
    ...(ask.link ? [`Decide in Paws: ${ask.link}`] : []),
    LINK_ASK_REPLY,
  ].join("\n\n");
}

function decided(ask: LinkAsk, decision: LinkAskDecision): string {
  const commit = shortCommit(ask.headCommit);
  if (decision === "answer") return "answered in Paws";
  if (decision === "changes")
    return ask.kind === "rule"
      ? `sent the rule finding on ${commit} back to the agent in Paws`
      : `requested changes to ${commit} in Paws`;
  if (decision === "rethink") return "asked the agent to rethink the approach in Paws";
  if (decision === "continue")
    return ask.spend
      ? `allowed ${raises(ask.spend, true).join(" and ")} in Paws`
      : `allowed ${moreRounds(ask)} in Paws`;
  if (decision === "split") return "asked the agent to split the issue in Paws";
  if (decision === "stop") return `stopped the work${commit ? ` at ${commit}` : ""} in Paws`;
  return {
    bypass: `bypassed the failed checks on ${commit} in Paws`,
    screenshots: `accepted the screens of ${commit} in Paws`,
    risk: `approved the high-risk changes in ${commit} in Paws`,
    question: "answered in Paws",
    rounds: "answered in Paws",
    rule: `approved the rule break on ${commit} in Paws`,
    spend: "answered in Paws",
  }[ask.kind];
}

export function linkAskDecidedNote(
  ask: LinkAsk,
  decision: LinkAskDecision,
  by: string,
  note: string | null,
): string {
  const what = `${by} ${decided(ask, decision)}`;
  return note ? `${what}: ${note}` : `${what}.`;
}

function moreRounds(ask: LinkAsk): string {
  const limit = ask.rounds?.limit ?? null;
  if (limit === 1) return "1 more review round";
  return limit === null ? "more review rounds" : `${limit} more review rounds`;
}

export function linkAskHandoff(
  ask: LinkAsk,
  input: {
    decision: LinkAskDecision | "guidance";
    note: string | null;
    findings?: string;
  },
): string {
  const note = input.note?.trim() ?? "";
  if (ask.kind === "rounds") return roundsHandoff(ask, input.decision, note);
  if (ask.kind === "spend" && input.decision === "split")
    return [
      "Handoff from the previous session.",
      `This item reached its agent ${ask.spend?.turns ? "turn limit" : "spend budget"}. A person asked you to split this issue instead of continuing: ${splitInstruction(ask.spend?.split)}`,
    ].join("\n");
  const lead =
    input.decision === "guidance"
      ? `A person replied in Linear while Paws waited for a decision on ${shortCommit(ask.headCommit)} (${LINK_ASK_ACTIONS[ask.kind].toLowerCase()}). The reply is guidance and approves nothing:`
      : input.decision === "answer"
        ? `A person answered in Paws: ${ask.title}`
        : `A person ${decided(ask, input.decision)}${note ? ":" : "."}`;
  const findings = input.findings?.trim() ?? "";
  return [
    "Handoff from the previous session.",
    lead,
    ...(note ? [note] : []),
    ...(findings
      ? [
          "The rule below is set to onFail: approve, and nobody approved the break. Fix the finding:",
          findings,
        ]
      : []),
  ].join("\n");
}

function splitInstruction(max = 2): string {
  return `call propose_split with at most ${max} sub-issues that together finish the issue, each small enough for one pull request, then end your turn.`;
}

function roundsHandoff(ask: LinkAsk, decision: LinkAskDecision | "guidance", note: string): string {
  const count = ask.rounds?.rounds.length ?? 0;
  const lead =
    decision === "split"
      ? `The independent review failed ${count} rounds in a row. A person asked you to split this issue instead of fixing more findings: ${splitInstruction(ask.rounds?.split)}`
      : decision === "continue"
        ? `The independent review failed ${count} rounds in a row. A person allowed ${moreRounds(ask)}: fix the open findings.`
        : `The independent review failed ${count} rounds in a row and the fixes kept missing. A person asked you to rethink the approach: step back from patching each finding, find what the findings have in common${rethinkFocus(ask.rounds)}, and change the design so that class of bug cannot occur.`;
  return [
    "Handoff from the previous session.",
    lead,
    ...(note ? [`Note from the person: ${note}`] : []),
    ...(ask.rounds?.handoff ? [ask.rounds.handoff] : []),
  ].join("\n");
}

export function reviewRoundsDetail(rounds: LinkAskRounds): string {
  const count = rounds.rounds.length;
  const open = rounds.open.length;
  const named = recurringClass(rounds);
  const recurring =
    named !== null
      ? ` The class of bug that keeps coming back is "${named}" (${rounds.open.filter((finding) => finding.bugClass === named).length} of ${open} open findings).`
      : open > 0
        ? ` ${open === 1 ? "The open finding" : "Open findings"}: ${openFindings(rounds)}.`
        : "";
  const early = rounds.early
    ? ` Rounds ${rounds.early} and ${rounds.early - 1} each found new P1s, so the fixes aren't converging.`
    : "";
  return `The independent review failed ${count} ${count === 1 ? "round" : "rounds"} and ${open} ${open === 1 ? "finding is" : "findings are"} still open.${early}${roundSizes(rounds)}${recurring} Rethink the approach, keep going, ${rounds.split ? "split the issue, " : ""}or stop.${rounds.split && rounds.recommendSplit ? `\n\nRecommended: split. ${rounds.recommendSplit}` : ""}`;
}

function recurringClass(rounds: LinkAskRounds): string | null {
  const named = rounds.bugClass;
  return named !== null && rounds.open.some((finding) => finding.bugClass === named) ? named : null;
}

function openFindings(rounds: LinkAskRounds): string {
  const listed = rounds.open
    .slice(0, 3)
    .map((finding) =>
      [`${finding.severity} at ${finding.location}`, finding.sentence?.replace(/[.!?]$/, "")]
        .filter(Boolean)
        .join(": "),
    );
  const more = rounds.open.length - listed.length;
  return `${listed.join("; ")}${more > 0 ? `; and ${more} more` : ""}`;
}

function rethinkFocus(rounds: LinkAskRounds | null): string {
  if (rounds === null) return "";
  const named = recurringClass(rounds);
  if (named !== null) return ` (most are ${named})`;
  return rounds.open.length > 0 ? ` (start from the open findings: ${openFindings(rounds)})` : "";
}

function roundSizes(rounds: LinkAskRounds): string {
  const sized = rounds.rounds.filter((round) => round.lines !== undefined);
  if (sized.length === 0) return "";
  const sizes = sized.map(
    (round) =>
      `${shortCommit(round.head)} ${round.lines!.toLocaleString("en-US")} ${round.lines === 1 ? "line" : "lines"}${
        round.files === undefined
          ? ""
          : ` in ${round.files} ${round.files === 1 ? "file" : "files"}`
      }`,
  );
  return ` Diff size per round: ${sizes.join(", ")}.`;
}

export function shortCommit(head: string): string {
  return head.slice(0, 7);
}

type OpenLinkAsk = {
  asker: QuestionAsker;
  kind: LinkAskKind;
  head: string;
  link: string;
  title?: string;
  detail: string;
  answerers: readonly string[];
  rounds?: LinkAskRounds;
  findings?: string;
  failedChecks?: readonly string[];
  spend?: LinkAskSpend;
  now: number;
};

type LinkAskSteps = (
  q: Q,
  asker: QuestionAsker,
  kind: "link",
  body: string,
  input: { reason: string; context: string; options: string[]; now: number },
) => Steps<{ question: StoredQuestion }>;

export function* openLinkAskSteps(
  q: Q,
  input: OpenLinkAsk & { ask?: LinkAskSteps },
): Steps<{ question: StoredQuestion; linkAsk: LinkAsk }> {
  const title =
    input.title ??
    (input.spend
      ? spendTitle(input.spend)
      : input.rounds?.early
        ? `The fixes on ${shortCommit(input.head)} aren't converging.`
        : linkAskTitle(input.kind, input.head));
  const detail = input.spend ? spendDetail(input.spend) : input.detail;
  const { question } = yield* (input.ask ?? askQuestionSteps)(
    q,
    input.asker,
    "link",
    linkAskBody({
      title,
      detail: [detail, input.findings].filter(Boolean).join("\n"),
      link: input.link,
    }),
    {
      reason: `link:${input.kind}`,
      options: linkAskChoices(
        input.kind,
        input.head,
        input.failedChecks,
        input.rounds,
        input.spend,
      ).map(({ label }) => label),
      context: JSON.stringify({ link: input.link, label: LINK_ASK_ACTIONS[input.kind] }),
      now: input.now,
    },
  );
  const linkAsk = yield* insertLinkAskSteps(q, {
    questionId: question.id,
    itemId: input.asker.itemId,
    kind: input.kind,
    headCommit: input.head,
    link: input.link,
    title,
    detail,
    answerers: [...new Set(input.answerers.filter((id) => id.trim() !== ""))],
    createdAt: input.now,
    ...(input.rounds === undefined ? {} : { rounds: input.rounds }),
    ...(input.spend === undefined ? {} : { spend: input.spend }),
  });
  return { question, linkAsk };
}

export function* addLinkAskUrlSteps(q: Q, question: StoredQuestion, now: number): Steps<void> {
  const shown = linkAskShown(question);
  if (shown === null || (yield* noLinearSessionSteps(q, question.itemId))) return;
  yield* enqueueOutboxOnceSteps(q, {
    target: "linear",
    op: "linear.session.links",
    orderingKey: question.sessionId,
    priority: 5,
    idempotencyKey: `link-ask-url:${question.id}`,
    payload: { sessionId: question.sessionId, addedExternalUrls: [shown] },
    now,
  });
}

export function* removeLinkAskUrlSteps(q: Q, questionId: string, now: number): Steps<void> {
  const ask = yield* getLinkAskSteps(q, questionId);
  const sessionId = (yield* getQuestionSteps(q, questionId))?.sessionId;
  if (ask === null || !ask.link || sessionId === undefined) return;
  if (yield* noLinearSessionSteps(q, ask.itemId)) return;
  yield* enqueueOutboxOnceSteps(q, {
    target: "linear",
    op: "linear.session.links",
    orderingKey: sessionId,
    priority: 5,
    idempotencyKey: `link-ask-url-removed:${questionId}`,
    payload: { sessionId, removedExternalUrls: [ask.link] },
    now,
  });
}

function* noLinearSessionSteps(q: Q, itemId: string): Steps<boolean> {
  const item = yield* getWorkItemSteps(q, itemId);
  return item !== null && pawsOnlySession(item);
}

function linkAskShown(question: StoredQuestion): { label: string; url: string } | null {
  const context = JSON.parse(question.context ?? "{}") as { link?: unknown; label?: unknown };
  return typeof context.link === "string" && context.link && typeof context.label === "string"
    ? { label: context.label, url: context.link }
    : null;
}

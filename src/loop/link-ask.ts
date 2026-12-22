import { askSteps, restartSteps } from "./operations";
import { JOB_KIND } from "../core";
import {
  outboxKeyExistsSteps,
  setQuestionHandoffVersionSteps,
  applyLinearTurnsSteps,
  applyWorkItemEventSteps,
  approveCloseoutBypassChecksSteps,
  auditWorkspaceAccessSteps,
  closeLinkAskSteps,
  commandInstance,
  delegatedLinearUserIdSteps,
  emitJobReady,
  enqueueJobOnceSteps,
  enqueueOutboxOnceSteps,
  failWorkItemSteps,
  getLinkAskSteps,
  getWorkItemSteps,
  grantSpendSteps,
  itemWorkspaceIdsSteps,
  listCloseoutBypassChecksSteps,
  listCloseoutRecoveriesSteps,
  mcpWorkOriginSteps,
  LINK_ASK_DECISIONS,
  LINK_ASK_NOTE_REQUIRED,
  openFixRecordsSteps,
  openLinkAsksSteps,
  schedulingProjectLeadSteps,
  sourcelessItemDeciderSteps,
  recordLinkAskDecisionSteps,
  reopenAskedFixRecordsSteps,
  saveCheckpointSteps,
  type LinkAsk,
  type LinkAskDecision,
  type LinkAskKind,
  type VisualReviewMark,
  type LinkAskRounds,
  type LinkAskSpend,
  type Q,
  type Steps,
  type WorkItemRecord,
  type Db,
} from "../db";
import {
  answerQuestionSteps,
  canAnswer,
  cancelQuestionSteps,
  getQuestionSteps,
  getVisualReviewSteps,
  LINK_ASK_ANCHORS,
  LINK_ASK_REMINDER_MS,
  LINK_ASK_REPLY,
  linkAskDecidedNote,
  linkAskHandoff,
  linkAskReminderBody,
  openLinkAskSteps,
  pawsOnlySession,
  removeLinkAskUrlSteps,
  shortCommit,
  type StoredQuestion,
} from "../questions";
import { BYPASS_REPLY } from "./closeout-recovery";
import type { VisualReviewBinding } from "../evidence";
import { worktreeBranch } from "./sources";
import {
  approveRiskSteps,
  mayDecideMcpRiskSteps,
  postRiskActivitySteps,
  riskDecidedNote,
  riskReplyHandoff,
  RISK_REPLY_NOTE,
  stopForRiskSteps,
} from "./risk-approval";
import {
  decideVisualReviewSteps,
  postNoteSteps,
  VISUAL_REVIEW_REPLY_NOTE,
  visualReviewBindingValidSteps,
} from "./visual-review";
import { dashboardIssuePath } from "../dashboard-links";
import { questionSession } from "./item-reads";

/** A Paws that only listens on localhost has no link a person can open, so it cannot ask this way. */
export const LINK_ASK_NEEDS_PUBLIC_URL =
  "Asking with a link needs a dashboard link a person can open. Set PAWS_PUBLIC_URL.";

/** What Paws posts when a reply in Linear answers a rounds ask. */
export const REVIEW_ROUNDS_REPLY_NOTE =
  "Sent your reply to the agent: it rethinks the approach with the open findings and a new round budget.";

const ENDED = new Set(["cancelled", "merged", "failed", "completed"]);

/** Whether this Paws can hand out a link the delegator can open. */
export function linkAskAvailable(publicUrl: string | null | undefined): publicUrl is string {
  return typeof publicUrl === "string" && publicUrl.startsWith("https://");
}

/** `https://paws.example/dashboard/issues/PAS-633#closeout` */
export function linkAskUrl(publicUrl: string, item: WorkItemRecord, kind: LinkAskKind): string {
  const issue = dashboardIssuePath(item.key);
  return `${publicUrl.replace(/\/+$/, "")}${issue}#${LINK_ASK_ANCHORS[kind]}`;
}

/**
 * Asks the delegator or the project lead for a decision on the item page:
 * the elicitation and the link on the
 * session, and one reminder after 24 hours. `pending` asks while the item
 * keeps verifying, as a pending-human check does.
 */
type AskWithLink = {
  item: WorkItemRecord;
  runId: string | null;
  kind: LinkAskKind;
  head: string;
  title?: string;
  detail: string;
  publicUrl: string | null;
  now: number;
  pending?: boolean;
  /** The item version the ask was decided on; a newer item makes the ask stale. */
  version?: number;
  rounds?: LinkAskRounds;
  findings?: string;
  failedChecks?: readonly string[];
  spend?: LinkAskSpend;
  /** Ask even without an https dashboard link: the ask shows on the item page only. */
  linkOptional?: boolean;
};

export function* askWithLinkSteps(
  q: Q,
  input: AskWithLink,
): Steps<{ question: StoredQuestion; linkAsk: LinkAsk }> {
  if (!linkAskAvailable(input.publicUrl) && input.kind !== "spend" && !input.linkOptional)
    throw new Error(LINK_ASK_NEEDS_PUBLIC_URL);
  const { item } = input;
  // Work from Linear asks in its Linear session; work with no issue asks on its Paws session.
  if (questionSession(item) === null) throw new Error("Question owner is stale");
  const answerers = [
    yield* delegatedLinearUserIdSteps(q, item.id),
    yield* schedulingProjectLeadSteps(q, item.id),
  ].filter((id): id is string => id !== null);
  const opened = yield* openLinkAskSteps(q, {
    ask: (reads, asker, ...rest) =>
      askSteps(
        reads,
        {
          ...asker,
          ...(input.pending ? { pending: true } : {}),
          ...(input.version === undefined ? {} : { version: input.version }),
        },
        ...rest,
      ),
    asker: { itemId: item.id, runId: input.runId, sessionId: item.sessionId },
    kind: input.kind,
    head: input.head,
    link: linkAskAvailable(input.publicUrl) ? linkAskUrl(input.publicUrl, item, input.kind) : "",
    ...(input.title === undefined ? {} : { title: input.title }),
    detail: input.detail,
    answerers,
    ...(input.rounds === undefined ? {} : { rounds: input.rounds }),
    ...(input.findings ? { findings: input.findings } : {}),
    failedChecks: input.failedChecks,
    ...(input.spend
      ? {
          spend: {
            ...input.spend,
            held: {
              ...input.spend.held,
              fixRecords: (yield* openFixRecordsSteps(q, item.id)).map(({ id }) => id),
            },
          },
        }
      : {}),
    now: input.now,
  });
  yield* enqueueJobOnceSteps(q, {
    queue: JOB_KIND.linkAskReminder,
    jobKey: `link-ask-reminder:${opened.question.id}`,
    payload: { questionId: opened.question.id },
    runAt: input.now + LINK_ASK_REMINDER_MS,
    now: input.now,
  });
  return opened;
}

/** Posts the one reminder while the ask is still open. Returns whether it posted. */
export async function remindLinkAsk(store: Db, questionId: string, now: number): Promise<boolean> {
  return await store.transaction(function* (q) {
    const question = yield* getQuestionSteps(q, questionId);
    const linkAsk = yield* getLinkAskSteps(q, questionId);
    if (question?.status !== "open" || linkAsk === null || linkAsk.closedAt !== null) return false;
    const item = yield* getWorkItemSteps(q, question.itemId);
    if (item === null || item.cancelRequested || ENDED.has(item.state)) return false;
    // Work with no Linear session shows the ask on its Paws session page; Linear gets no reminder.
    if (pawsOnlySession(item)) return false;
    if (yield* outboxKeyExistsSteps(q, `link-ask-reminder:${questionId}`)) return false;
    yield* enqueueOutboxOnceSteps(q, {
      target: "linear",
      op: "elicitation",
      orderingKey: question.sessionId,
      delivery: "ordered",
      idempotencyKey: `link-ask-reminder:${questionId}`,
      payload: {
        id: crypto.randomUUID(),
        sessionId: question.sessionId,
        questionId,
        body: linkAskReminderBody(linkAsk),
        options: question.options,
      },
      now,
    });
    return true;
  });
}

/**
 * What an `approve` did: `applied` false falls back to handing the decision to
 * the agent; `jobReady` wakes the job queue once the decision commits.
 */
export type LinkAskEffectResult = { applied: boolean; jobReady: boolean };

/** What an `approve` does for one kind, inside the decision's transaction. */
export type LinkAskEffects = Partial<
  Record<
    LinkAskKind,
    (q: Q, linkAsk: LinkAsk, item: WorkItemRecord, now: number) => Steps<LinkAskEffectResult>
  >
>;

/** One failed check a person bypasses on the item page, with their reason. */
export type LinkAskBypass = { checkId: string; reason: string };

export const BYPASS_REPLY_NOTE =
  "A reply in Linear cannot bypass a Closeout check. I sent it to the agent as guidance. Bypass a check with a reason on the item page in Paws:";

export const RULE_REPLY_NOTE =
  "A reply in Linear cannot approve a rule break. I sent the finding back to the agent with your reply. Approve a break with a reason on the item page in Paws:";

export function linkAskAnswerAllowed(linkAsk: LinkAsk, answeredBy: string): boolean {
  return canAnswer({ kind: "link", allowedIds: linkAsk.answerers }, { id: answeredBy });
}

/**
 * A signed-in person decided on the item page. Checks `canAnswer` against the
 * delegator and the project lead (or, for an item with no source, the person
 * who started it and the workspace's admins), writes the Audit history row, closes the
 * ask, posts what was decided, and hands the item on. `stop` is Stop on the
 * Risk card: the item stops and its pull request stays open.
 */
export async function decideLinkAsk(
  store: Db,
  input: {
    questionId: string;
    decision: LinkAskDecision;
    note: string | null;
    /** The checks a bypass approval bypasses, each with its reason. */
    bypasses?: readonly LinkAskBypass[];
    answeredBy: string;
    eventKey?: string;
    actor: { workspaceId: string; userId: string; name: string };
    /** The person is a workspace admin; admins decide on work with no source. */
    workspaceAdmin?: boolean;
    /** Screenshots a person drew on to request changes on a visual review. */
    marks?: readonly VisualReviewMark[];
    /** The open review the upload was checked against; rechecked in this transaction. */
    binding?: VisualReviewBinding;
    now: number;
  },
  effects: LinkAskEffects = {},
): Promise<"answered" | "forbidden" | "rejected"> {
  let jobReady = false;
  const notifications = { ready: false };
  const decided = store.transaction(function* (q): Steps<"answered" | "forbidden" | "rejected"> {
    const { now } = input;
    const linkAsk = yield* getLinkAskSteps(q, input.questionId);
    const question = yield* getQuestionSteps(q, input.questionId);
    if (linkAsk === null || linkAsk.closedAt !== null || question?.status !== "open")
      return "rejected";
    const item = yield* getWorkItemSteps(q, linkAsk.itemId);
    if (item === null || item.cancelRequested || ENDED.has(item.state)) return "rejected";
    if (input.eventKey && (item.sessionId !== question.sessionId || item.state === "paused"))
      return "rejected";
    // On the item page, the risk ask of work added through MCP goes by who started it.
    const origin =
      linkAsk.kind === "risk" && input.eventKey === undefined
        ? yield* mcpWorkOriginSteps(q, item.id)
        : null;
    // A marked screenshot submitted to a native review is decided by the current starter or admin
    // in the transaction, even if the saved answerer list still names the person.
    const boundNativeReview =
      input.binding !== undefined && pawsOnlySession(item) && item.issue === null;
    const allowed = origin
      ? yield* mayDecideMcpRiskSteps(q, origin, input.actor)
      : boundNativeReview
        ? yield* sourcelessItemDeciderSteps(q, {
            itemId: item.id,
            workspaceId: input.actor.workspaceId,
            userId: input.actor.userId,
          })
        : linkAskAnswerAllowed(linkAsk, input.answeredBy) ||
          (input.workspaceAdmin === true && pawsOnlySession(item)) ||
          (item.issue === null &&
            input.eventKey === undefined &&
            (yield* sourcelessItemDeciderSteps(q, {
              itemId: item.id,
              workspaceId: input.actor.workspaceId,
              userId: input.actor.userId,
            })));
    if (!allowed) return "forbidden";
    if (input.binding !== undefined) {
      if (linkAsk.kind !== "screenshots") return "rejected";
      const review = yield* getVisualReviewSteps(q, linkAsk.questionId);
      if (
        review === null ||
        !(yield* visualReviewBindingValidSteps(q, {
          questionId: question.id,
          item,
          review,
          binding: input.binding,
          linkAsk,
          ...(input.marks ? { marks: input.marks } : {}),
        }))
      )
        return "rejected";
    }
    const linearStop = input.eventKey !== undefined && input.decision === "stop";
    if (!linearStop && !LINK_ASK_DECISIONS[linkAsk.kind].includes(input.decision))
      return "rejected";
    if (LINK_ASK_NOTE_REQUIRED.has(input.decision) && !input.note) return "rejected";
    if (input.decision === "split" && !(linkAsk.rounds?.split || linkAsk.spend?.split))
      return "rejected";
    if (input.decision === "stop" && linkAsk.kind === "risk")
      return yield* stopRiskAskSteps(q, store, linkAsk, item, input, notifications);
    const bypassing = linkAsk.kind === "bypass" && input.decision === "approve";
    // Approving a rule break needs a reason; it covers every rule the ask holds.
    const approvingRule = linkAsk.kind === "rule" && input.decision === "approve";
    if (approvingRule && !input.note?.trim()) return "rejected";
    const bypasses = bypassing
      ? yield* validBypassesSteps(q, linkAsk, input.bypasses ?? [])
      : approvingRule
        ? (yield* heldRulesSteps(q, linkAsk)).map((checkId) => ({
            checkId,
            reason: input.note!.trim(),
          }))
        : null;
    if ((bypassing || approvingRule) && !bypasses?.length) return "rejected";
    // The reasons are the note of a bypass: Audit history, the session note and the handoff carry them.
    const note =
      bypasses && bypassing
        ? bypasses.map((entry) => `${entry.checkId}: ${entry.reason}`).join("; ")
        : approvingRule
          ? input.note!.trim()
          : input.note;
    const answered = yield* answerQuestionSteps(q, question.id, {
      answer: note ? `${input.decision}: ${note}` : input.decision,
      answeredBy: input.answeredBy,
      eventKey: input.eventKey ?? `dashboard:${crypto.randomUUID()}`,
      now,
    });
    if (answered === null) return "rejected";
    if (input.eventKey)
      yield* applyLinearTurnsSteps(q, question.sessionId, [input.eventKey], item.id);
    yield* recordLinkAskDecisionSteps(q, linkAsk.questionId, {
      decision: input.decision,
      note,
      decidedBy: input.answeredBy,
      now,
    });
    if (
      bypasses &&
      !(yield* approveCloseoutBypassChecksSteps(q, linkAsk.questionId, {
        checks: bypasses,
        approvedBy: input.answeredBy,
        approvedByName: input.actor.name,
        now,
      }))
    )
      throw new Error("Closeout bypass checks changed while deciding");
    yield* auditWorkspaceAccessSteps(q, {
      workspaceId: input.actor.workspaceId,
      userId: input.actor.userId,
      action: `decision.${linkAsk.kind}.${input.decision}`,
      subject: [item.key, shortCommit(linkAsk.headCommit), ...(note ? [note] : [])].join(" · "),
      now,
    });
    yield* removeLinkAskUrlSteps(q, linkAsk.questionId, now);
    // A risk ask comes after the pull request response, so it posts through the risk gate's keys.
    if (linkAsk.kind === "risk" && (input.decision === "approve" || input.decision === "changes"))
      yield* postRiskActivitySteps(q, {
        sessionId: question.sessionId,
        item,
        kind: input.decision === "approve" ? "response" : "thought",
        body: riskDecidedNote(linkAsk, input.decision, input.actor.name, note),
        key: `decided:${linkAsk.questionId}`,
        now,
      });
    else
      yield* postNoteSteps(
        q,
        question.sessionId,
        item,
        linkAskDecidedNote(linkAsk, input.decision, input.actor.name, note),
        `link-ask-decided:${linkAsk.questionId}`,
        now,
      );
    if (
      linkAsk.kind === "screenshots" &&
      (input.decision === "approve" || input.decision === "changes") &&
      (yield* decideVisualReviewSteps(
        q,
        {
          linkAsk,
          decision: input.decision,
          feedback: input.note ?? "",
          answeredBy: input.answeredBy,
          ...(input.marks ? { marks: input.marks } : {}),
          now,
        },
        notifications,
      ))
    )
      return "answered";
    const current = (yield* getWorkItemSteps(q, item.id))!;
    // The approval binds to the ask's head; it never goes to the agent.
    if (input.decision === "approve" && linkAsk.kind === "risk") {
      jobReady = (yield* approveRiskSteps(q, linkAsk, current, now)).jobReady;
      return "answered";
    }
    const effect = input.decision === "approve" ? effects[linkAsk.kind] : undefined;
    if (effect) {
      const result = yield* effect(q, linkAsk, current, now);
      jobReady = result.jobReady;
      if (result.applied) return "answered";
    }
    if (linkAsk.kind === "spend" && input.decision === "continue") {
      jobReady = yield* keepGoingSteps(q, linkAsk, current, note, now);
      return "answered";
    }
    if (input.decision === "stop") {
      if (linkAsk.kind !== "rounds" && linkAsk.kind !== "spend")
        yield* failWorkItemSteps(
          q,
          current,
          "closeout",
          linkAsk.kind === "bypass"
            ? "Stopped while Closeout was blocked."
            : `Stopped by ${input.actor.name} while waiting for a decision.`,
          now,
          {
            stoppedByAnswer: true,
          },
        );
      else yield* stopAfterRoundsSteps(q, current, linkAsk, input.actor.name, now);
      return "answered";
    }
    yield* handBackSteps(
      q,
      current,
      question,
      linkAskHandoff(linkAsk, { ...input, note, ...(yield* ruleFindingsSteps(q, linkAsk)) }),
      now,
      notifications,
      linkAsk.kind === "risk" ? "review" : "answer",
      linkAsk.kind === "spend" ? { spendSplit: linkAsk.questionId } : undefined,
    );
    return "answered";
  });
  const outcome = await decided.catch((error: unknown) => {
    if (error instanceof KeepGoingRefused) return "rejected" as const;
    throw error;
  });
  if (jobReady || notifications.ready) emitJobReady(store);
  return outcome;
}

/** The rules a `rule` ask holds that nobody approved yet. */
function* heldRulesSteps(q: Q, linkAsk: LinkAsk): Steps<string[]> {
  return (yield* listCloseoutBypassChecksSteps(q, linkAsk.questionId))
    .filter((check) => check.approvedAt === null)
    .map((check) => check.checkId);
}

/** On a `rule` ask, the findings a send back or a reply in Linear hands the agent. */
function* ruleFindingsSteps(q: Q, linkAsk: LinkAsk): Steps<{ findings?: string }> {
  if (linkAsk.kind !== "rule") return {};
  const findings = (yield* listCloseoutBypassChecksSteps(q, linkAsk.questionId))
    .map((check) => check.message.trim())
    .filter(Boolean)
    .join("\n\n");
  return findings ? { findings } : {};
}

/**
 * Stop on the Risk card, inside the decision's transaction: answers and closes the ask, writes
 * the Audit history row and stops the item with its pull request left open.
 */
function* stopRiskAskSteps(
  q: Q,
  store: Db,
  linkAsk: LinkAsk,
  item: WorkItemRecord,
  input: {
    questionId: string;
    note: string | null;
    answeredBy: string;
    eventKey?: string;
    actor: { workspaceId: string; userId: string; name: string };
    now: number;
  },
  notifications: { ready: boolean },
): Steps<"answered" | "rejected"> {
  const { now } = input;
  const answered = yield* answerQuestionSteps(q, linkAsk.questionId, {
    answer: input.note ? `stop: ${input.note}` : "stop",
    answeredBy: input.answeredBy,
    eventKey: input.eventKey ?? `dashboard:${crypto.randomUUID()}`,
    now,
  });
  if (answered === null) return "rejected";
  if (input.eventKey)
    yield* applyLinearTurnsSteps(q, answered.sessionId, [input.eventKey], item.id);
  yield* closeLinkAskSteps(q, linkAsk.questionId, {
    reason: "cancelled",
    ...(input.note ? { note: input.note } : {}),
    by: input.answeredBy,
    now,
  });
  yield* auditWorkspaceAccessSteps(q, {
    workspaceId: input.actor.workspaceId,
    userId: input.actor.userId,
    action: "decision.risk.stop",
    subject: [item.key, shortCommit(linkAsk.headCommit), ...(input.note ? [input.note] : [])].join(
      " · ",
    ),
    now,
  });
  yield* removeLinkAskUrlSteps(q, linkAsk.questionId, now);
  if (
    !(yield* stopForRiskSteps(
      q,
      linkAsk,
      (yield* getWorkItemSteps(q, item.id))!,
      input.actor.name,
      now,
      commandInstance(store),
      notifications,
    ))
  )
    throw new Error("The item changed before Stop committed");
  return "answered";
}

/**
 * The checks a bypass may waive: at least one, each offered by this ask and
 * not decided yet, each once, each with a reason. Null otherwise.
 */
function* validBypassesSteps(
  q: Q,
  linkAsk: LinkAsk,
  bypasses: readonly LinkAskBypass[],
): Steps<LinkAskBypass[] | null> {
  const offered = new Set(
    (yield* listCloseoutBypassChecksSteps(q, linkAsk.questionId))
      .filter((check) => check.approvedAt === null)
      .map((check) => check.checkId),
  );
  const chosen = bypasses.map((entry) => ({
    checkId: entry.checkId,
    reason: entry.reason.trim(),
  }));
  const ids = new Set(chosen.map((entry) => entry.checkId));
  if (
    chosen.length === 0 ||
    ids.size !== chosen.length ||
    chosen.some((entry) => !offered.has(entry.checkId) || entry.reason === "")
  )
    return null;
  return chosen;
}

/**
 * A person bypassed checks on the item page: the item verifies the same head
 * again, and the bypass rows (bound to that head and policy digest) waive the
 * checks, as `recoveryOptions` reads them.
 */
export function* reverifyBypassedSteps(
  q: Q,
  linkAsk: LinkAsk,
  item: WorkItemRecord,
  now: number,
): Steps<LinkAskEffectResult> {
  const recovery = (yield* listCloseoutRecoveriesSteps(q, item.id)).find(
    (entry) => entry.questionId === linkAsk.questionId,
  );
  if (recovery === undefined || item.state !== "awaiting_input")
    return { applied: false, jobReady: false };
  yield* setQuestionHandoffVersionSteps(q, linkAsk.questionId, 0);
  yield* applyWorkItemEventSteps(q, item.id, "reverify_requested", { now });
  yield* saveCheckpointSteps(q, item.id, {
    phase: "verifying",
    baseSha: recovery.base,
    wipCommit: recovery.head,
  });
  const { inserted } = yield* enqueueJobOnceSteps(q, {
    queue: JOB_KIND.reverify,
    jobKey: `closeout-bypass:${linkAsk.questionId}`,
    payload: { itemId: item.id },
    now,
  });
  return { applied: true, jobReady: inserted };
}

/**
 * Hands a guidance reply to the agent. On a visual review or risk approval
 * the reply is the change request, as Request changes on the page.
 */
export async function guideLinkAsk(
  store: Db,
  input: { questionId: string; eventKey: string; body: string; answeredBy: string; now: number },
): Promise<boolean> {
  const notifications = { ready: false };
  const guided = await store.transaction(function* (q) {
    const { now } = input;
    const linkAsk = yield* getLinkAskSteps(q, input.questionId);
    const question = yield* getQuestionSteps(q, input.questionId);
    if (linkAsk === null || linkAsk.closedAt !== null || question?.status !== "open") return false;
    const item = yield* getWorkItemSteps(q, linkAsk.itemId);
    if (item === null || item.cancelRequested || ENDED.has(item.state)) return false;
    // On a rounds ask the reply is Rethink the approach, with the reply as the note.
    const rethink = linkAsk.kind === "rounds";
    const split = rethink && !!linkAsk.rounds?.split && /^\s*split[.!]?\s*$/i.test(input.body);
    const answered = yield* answerQuestionSteps(q, question.id, {
      answer: `${split ? "split" : rethink ? "rethink" : "guidance"}: ${input.body}`,
      answeredBy: input.answeredBy,
      eventKey: input.eventKey,
      now,
    });
    if (answered === null) return false;
    if (rethink)
      yield* recordLinkAskDecisionSteps(q, linkAsk.questionId, {
        decision: split ? "split" : "rethink",
        note: input.body,
        decidedBy: input.answeredBy,
        now,
      });
    else
      yield* closeLinkAskSteps(q, linkAsk.questionId, {
        reason: "guidance",
        note: input.body,
        by: input.answeredBy,
        now,
      });
    yield* removeLinkAskUrlSteps(q, linkAsk.questionId, now);
    if (item.sessionId === question.sessionId)
      yield* applyLinearTurnsSteps(q, question.sessionId, [input.eventKey], item.id);
    if (linkAsk.kind === "risk") {
      yield* postRiskActivitySteps(q, {
        sessionId: question.sessionId,
        item,
        kind: "thought",
        body: RISK_REPLY_NOTE,
        key: `reply:${linkAsk.questionId}`,
        now,
      });
      yield* handBackSteps(
        q,
        (yield* getWorkItemSteps(q, item.id))!,
        question,
        riskReplyHandoff(linkAsk, input.body),
        now,
        notifications,
        "review",
      );
      return true;
    }
    const changes =
      linkAsk.kind === "screenshots" &&
      (yield* decideVisualReviewSteps(
        q,
        {
          linkAsk,
          decision: "changes",
          feedback: input.body,
          answeredBy: input.answeredBy,
          now,
        },
        notifications,
      ));
    yield* postNoteSteps(
      q,
      question.sessionId,
      item,
      rethink
        ? REVIEW_ROUNDS_REPLY_NOTE
        : changes
          ? VISUAL_REVIEW_REPLY_NOTE
          : linkAsk.kind === "bypass" && BYPASS_REPLY.test(input.body)
            ? `${BYPASS_REPLY_NOTE} ${linkAsk.link}`
            : linkAsk.kind === "rule"
              ? `${RULE_REPLY_NOTE} ${linkAsk.link}`
              : LINK_ASK_REPLY,
      `link-ask-guidance:${linkAsk.questionId}`,
      now,
    );
    if (changes) return true;
    yield* handBackSteps(
      q,
      (yield* getWorkItemSteps(q, item.id))!,
      question,
      linkAskHandoff(linkAsk, {
        decision: split ? "split" : "guidance",
        note: split ? null : input.body,
        ...(yield* ruleFindingsSteps(q, linkAsk)),
      }),
      now,
      notifications,
    );
    return true;
  });
  if (notifications.ready) emitJobReady(store);
  return guided;
}

/**
 * Head `head` is the item's candidate now. Every open link ask bound to
 * another commit closes undecided; the next one is asked about `head`.
 * `keep` names asks whose commit has the same patch as `head`, which stay
 * open. Returns how many closed.
 */
export async function closeLinkAsksOnHead(
  store: Db,
  itemId: string,
  head: string,
  now: number,
  keep: readonly string[] = [],
): Promise<number> {
  return await store.transaction(function* (q) {
    const moved = (yield* openLinkAsksSteps(q, itemId)).filter(
      (entry) => entry.headCommit !== head && !keep.includes(entry.questionId),
    );
    const item = yield* getWorkItemSteps(q, itemId);
    for (const linkAsk of moved) {
      yield* closeLinkAskSteps(q, linkAsk.questionId, { reason: "head_moved", now });
      const question = yield* getQuestionSteps(q, linkAsk.questionId);
      if (question?.status === "open" || question?.status === "queued")
        yield* cancelQuestionSteps(q, linkAsk.questionId, now);
      yield* removeLinkAskUrlSteps(q, linkAsk.questionId, now);
      if (item !== null && question !== null && question.status === "open")
        yield* postNoteSteps(
          q,
          question.sessionId,
          item,
          `The decision on ${shortCommit(linkAsk.headCommit)} is closed: the branch moved to ${shortCommit(head)}.`,
          `link-ask-moved:${linkAsk.questionId}`,
          now,
        );
    }
    return moved.length;
  });
}

/** Stop on a rounds ask: the item fails as asked, and the branch keeps the work. */
function* stopAfterRoundsSteps(
  q: Q,
  item: WorkItemRecord,
  linkAsk: LinkAsk,
  by: string,
  now: number,
): Steps<void> {
  const resumed =
    item.state === "awaiting_input"
      ? yield* applyWorkItemEventSteps(q, item.id, "answer_received")
      : item;
  const rounds = linkAsk.rounds?.rounds.length ?? 0;
  yield* failWorkItemSteps(
    q,
    resumed,
    linkAsk.spend ? "spend_budget" : "closeout:review_rounds",
    `Stopped ${linkAsk.spend ? `at the agent ${linkAsk.spend.turns ? "turn limit" : "spend budget"}` : `after ${rounds} failed review ${rounds === 1 ? "round" : "rounds"}`}, as ${by} asked in Paws. The work is on branch \`${resumed.branchName || worktreeBranch(resumed)}\`.`,
    now,
  );
}

class KeepGoingRefused extends Error {}

export const LIMIT_RAISED_NOTE = "The item limits were raised, so Paws keeps going.";

export async function keepGoingUnderLimit(
  store: Db,
  questionId: string,
  underLimit: (q: Q, itemId: string) => Steps<boolean>,
  now: number,
): Promise<string | null> {
  let armed = false;
  const resumed = store.transaction(function* (q): Steps<string | null> {
    const linkAsk = yield* getLinkAskSteps(q, questionId);
    const question = yield* getQuestionSteps(q, questionId);
    if (!linkAsk?.spend || linkAsk.closedAt !== null || question?.status !== "open") return null;
    const item = yield* getWorkItemSteps(q, linkAsk.itemId);
    if (item?.state !== "awaiting_input" || item.cancelRequested) return null;
    if (!(yield* underLimit(q, item.id))) return null;
    const answer = { answer: "continue", answeredBy: "paws", now };
    const eventKey = `limits:${questionId}`;
    if (!(yield* answerQuestionSteps(q, questionId, { ...answer, eventKey }))) return null;
    const decided = { decision: "continue" as const, note: null, decidedBy: "paws", now };
    yield* recordLinkAskDecisionSteps(q, questionId, decided);
    const label = item.key;
    yield* auditWorkspaceAccessSteps(q, {
      workspaceId: (yield* itemWorkspaceIdsSteps(q, [item.id])).get(item.id) ?? null,
      ...{ userId: null, action: "decision.spend.continue", now },
      subject: [label, shortCommit(linkAsk.headCommit), LIMIT_RAISED_NOTE].join(" · "),
    });
    yield* removeLinkAskUrlSteps(q, questionId, now);
    const key = `link-ask-decided:${questionId}`;
    yield* postNoteSteps(q, question.sessionId, item, LIMIT_RAISED_NOTE, key, now);
    const current = (yield* getWorkItemSteps(q, item.id))!;
    armed = yield* keepGoingSteps(q, linkAsk, current, null, now, false);
    return label;
  });
  const outcome = await resumed.catch((error: unknown) => {
    if (error instanceof KeepGoingRefused) return null;
    throw error;
  });
  if (armed) emitJobReady(store);
  return outcome;
}

function* keepGoingSteps(
  q: Q,
  linkAsk: LinkAsk,
  item: WorkItemRecord,
  note: string | null,
  now: number,
  raise = true,
): Steps<boolean> {
  const held = linkAsk.spend!.held;
  const restarted = yield* restartSteps(q, item, {
    reason: held.reason,
    body: [held.handoff, ...(note?.trim() ? [`Note from the person: ${note.trim()}`] : [])].join(
      "\n",
    ),
    carried: held.payload,
    keepFixRounds: true,
    jobKey: `resume:spend:${linkAsk.questionId}`,
    now,
  });
  if (restarted === null) throw new KeepGoingRefused();
  if (raise) yield* grantSpendSteps(q, linkAsk);
  yield* reopenAskedFixRecordsSteps(q, held.fixRecords ?? []);
  yield* setQuestionHandoffVersionSteps(
    q,
    linkAsk.questionId,
    (yield* getWorkItemSteps(q, item.id))!.version,
  );
  return restarted.armed;
}

function* handBackSteps(
  q: Q,
  item: WorkItemRecord,
  question: StoredQuestion,
  body: string,
  now: number,
  notifications: { ready: boolean },
  /** A risk change request restarts the item as a changes-requested review does. */
  reason: "answer" | "review" = "answer",
  carried?: Record<string, unknown>,
): Steps<void> {
  const restarted = yield* restartSteps(q, item, {
    reason,
    body,
    ...(carried ? { carried } : {}),
    jobKey: `resume:link-ask:${question.id}`,
    now,
  });
  if (restarted?.armed) notifications.ready = true;
  if (restarted !== null)
    yield* setQuestionHandoffVersionSteps(
      q,
      question.id,
      (yield* getWorkItemSteps(q, item.id))!.version,
    );
}

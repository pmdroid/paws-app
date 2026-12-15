import {
  auditWorkspaceAccessSteps,
  discardLinearTurnsSteps,
  enqueueOutboxOnceSteps,
  getLinearSessionSteps,
  getLinkAskSteps,
  getWorkItemSteps,
  listCloseoutBypassChecksSteps,
  listLinkAsksSteps,
  setPendingLinearChoiceSteps,
  workspaceForOrganizationSteps,
  workspaceLinearMemberSteps,
  workspaceMemberUsable,
  workItemForSessionSteps,
  type Db,
  type LinkAsk,
  type Q,
  type Steps,
} from "../db";
import type { AcceptedLinearEvent } from "../linear";
import {
  findOpenQuestionSteps,
  getQuestionSteps,
  LINK_ASK_ANSWERERS,
  linkAskChoices,
  shortCommit,
  type LinkAskAnswer,
  type StoredQuestion,
} from "../questions";
import { linkAskAnswerAllowed } from "./link-ask";
import { postNoteSteps } from "./visual-review";

const NO_LONGER_WAITING = "This decision is no longer waiting.";
const ASK_FOR_NOTE = "Write why (or what to change). Reply `cancel` to choose again.";
const COMMIT_CHOICE = /^(?:Approve |Accept the screens of |Bypass )/;

export function* closedLinearChoiceSteps(q: Q, sessionId: string, body: string, itemId?: string) {
  if (!COMMIT_CHOICE.test(body)) return null;
  const id = itemId ?? (yield* workItemForSessionSteps(q, sessionId))?.id;
  if (!id) return null;
  for (const ask of (yield* listLinkAsksSteps(q, id)).reverse()) {
    if (ask.closedAt === null) continue;
    const question = yield* getQuestionSteps(q, ask.questionId);
    if (question?.sessionId === sessionId && question.options.includes(body)) return ask;
  }
  return null;
}

type Submit = (
  input: Parameters<LinkAskAnswer>[0] & { eventKey: string },
) => ReturnType<LinkAskAnswer>;

export async function answerLinearLinkAsk(
  store: Db,
  event: AcceptedLinearEvent,
  open: StoredQuestion | null,
  now: number,
  submit: Submit,
): Promise<boolean> {
  const { sessionId, dedupeKey } = event;
  const body = event.body?.trim();
  if (!sessionId || !body || (open?.kind !== "link" && !COMMIT_CHOICE.test(body))) return false;
  if (open && open.kind !== "link" && open.options.includes(body)) return false;
  const author = event.actorId ?? "";
  const reply = function* (q: Q, target: LinkAsk, message: string): Steps<true> {
    const item = yield* getWorkItemSteps(q, target.itemId);
    if (item) yield* postNoteSteps(q, sessionId, item, message, `link-ask-reply:${dedupeKey}`, now);
    yield* discardLinearTurnsSteps(q, sessionId, [dedupeKey]);
    return true;
  };
  const result = await store.transaction(function* (q) {
    const at =
      event.activityCreatedAtMs === undefined ? event.updatedAtMs : event.activityCreatedAtMs;
    const current =
      open?.kind === "link" && at !== null && at > open.createdAt
        ? yield* getLinkAskSteps(q, open.id)
        : null;
    const ask = current?.closedAt === null ? current : null;
    const pending = ask?.pendingLinearChoice;
    const checks =
      ask?.kind === "bypass"
        ? (yield* listCloseoutBypassChecksSteps(q, ask.questionId))
            .filter(({ approvedAt }) => approvedAt === null)
            .map(({ checkId }) => checkId)
        : [];
    const choices = ask
      ? linkAskChoices(
          ask.kind,
          ask.headCommit,
          checks,
          ask.rounds?.split,
          ask.rounds?.spend?.stepUsd,
        )
      : [];
    const ownNote = pending != null && pending.author === author;
    const choice = choices.find(({ label }) => label === (ownNote ? pending.label : body));
    if (!ask || (!choice && ask.kind !== "question")) {
      const closed = yield* closedLinearChoiceSteps(q, sessionId, body, open?.itemId);
      if (closed) return yield* reply(q, closed, NO_LONGER_WAITING);
      if (ask && pending)
        return yield* reply(q, ask, "Paws is waiting for the person who selected this option.");
      return false;
    }

    const org = (yield* getLinearSessionSteps(q, sessionId))?.organizationId;
    const workspace = org ? yield* workspaceForOrganizationSteps(q, org) : null;
    const member = workspace ? yield* workspaceLinearMemberSteps(q, workspace.id, author) : null;
    const item = yield* getWorkItemSteps(q, ask.itemId);
    if (item?.sessionKey !== sessionId || item.state === "paused")
      return yield* reply(q, ask, NO_LONGER_WAITING);
    const refusal = {
      workspaceId: workspace?.id ?? null,
      userId: member?.userId ?? null,
      action: "decision.refused",
      subject: `${item.linearIdentifier ?? item.id} ${shortCommit(ask.headCommit)} ${ask.kind}`,
      now,
    };
    const decision = choice?.decision ?? "answer";
    const needsNote =
      decision === "changes" ||
      (decision === "approve" && (ask.kind === "bypass" || ask.kind === "rule"));
    const collectingNote = (ownNote && body === "cancel") || (!ownNote && needsNote);
    if (!workspaceMemberUsable(member) || (collectingNote && !linkAskAnswerAllowed(ask, author))) {
      if (!choice) return false;
      yield* auditWorkspaceAccessSteps(q, refusal);
      return yield* reply(q, ask, LINK_ASK_ANSWERERS);
    }
    if (collectingNote) {
      if (!ownNote && pending)
        return yield* reply(q, ask, "Paws is waiting for the person who selected this option.");
      const cancelled = ownNote && body === "cancel";
      if (
        (yield* findOpenQuestionSteps(q, sessionId))?.id !== ask.questionId ||
        !(yield* setPendingLinearChoiceSteps(
          q,
          ask.questionId,
          pending ?? null,
          cancelled ? null : { author, label: choice!.label },
        ))
      )
        return yield* reply(q, ask, NO_LONGER_WAITING);
      yield* enqueueOutboxOnceSteps(q, {
        target: "linear",
        op: "elicitation",
        orderingKey: sessionId,
        idempotencyKey: `linear-link-ask:${dedupeKey}`,
        payload: {
          id: crypto.randomUUID(),
          sessionId,
          questionId: ask.questionId,
          body: cancelled ? open!.body : ASK_FOR_NOTE,
          options: cancelled ? choices.map(({ label }) => label) : [],
        },
        now,
      });
      yield* discardLinearTurnsSteps(q, sessionId, [dedupeKey]);
      return true;
    }
    const note = ownNote || decision === "answer" ? body : null;
    return {
      ask,
      refusal,
      input: {
        questionId: ask.questionId,
        decision,
        note,
        ...(choice?.checks
          ? { bypasses: choice.checks.map((checkId) => ({ checkId, reason: body })) }
          : {}),
        answeredBy: author,
        actor: { workspaceId: member.workspaceId, userId: member.userId, name: member.name },
        eventKey: dedupeKey,
      },
    };
  });
  if (typeof result === "boolean") return result;

  const outcome = await submit(result.input);
  if (outcome === "forbidden" && result.input.decision === "answer") return false;
  if (outcome !== "answered")
    await store.transaction(function* (q) {
      if (outcome === "forbidden") yield* auditWorkspaceAccessSteps(q, result.refusal);
      yield* reply(q, result.ask, outcome === "forbidden" ? LINK_ASK_ANSWERERS : NO_LONGER_WAITING);
    });
  return true;
}

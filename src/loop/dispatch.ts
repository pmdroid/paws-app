import { journalCaught } from "../journal";
import { acknowledgementBody } from "../linear";
import type {
  ActionDetails,
  ActivityKind,
  AuthSignal,
  SelectOption,
  SessionPlanStep,
  SessionUpdate,
  SessionUrl,
  LinearFileTransfer,
  TrackerAdapter,
  TrackerRequestOptions,
} from "../linear";
import type { OutboxRow, OutboxDeliveryContext } from "../db";
import {
  askedQuestionOpenSteps,
  delegatedLinearUserIdSteps,
  enqueueOutboxOnceSteps,
  ensureLinearSessionSteps,
  latestOpenIssueSessionSteps,
  getEvidenceSteps,
  getPlanProposalSteps,
  getIssueSplitSteps,
  recordSplitFiledSteps,
  redactQuestionSteps,
  prepareLinearActivitySteps,
  recordPlanFiledSteps,
  recordPlanProjectProgress,
  setEvidenceAssetUrlSteps,
  listOutboxSteps,
  OutboxQuestionHold,
  questionEventConsumedSteps,
  sentOpenElicitationSteps,
  sessionAwaitsFinishSteps,
  sessionDelegatorDetailSteps,
  type Db,
  type Q,
  type Steps,
} from "../db";
import { createHash } from "node:crypto";
import { isLinearSessionDetail, type LinearSessionDetail } from "../config";
import { readEvidenceBytes, type EvidenceStorage } from "../evidence";
import { getQuestionSteps, getVisualReviewSteps, visualReviewBody } from "../questions";
import { slackTaskUpdateSteps, type SlackTaskUpdateKind } from "../slack";
import {
  AFTER_PULL_REQUEST_RESPONSE,
  AFTER_PULL_REQUEST_THOUGHT,
  activityPosts,
  canReportProgressSteps,
  CLOSEOUT_KEEPALIVE_PREFIX,
} from "./activity-policy";
import { evidenceFileUrl, inlineEvidenceImage, PULL_REQUEST_PROOF_LIMIT } from "./artifacts";
import { proofParagraph } from "./pull-request-response";
import {
  PLAN_WITHHELD,
  PROPOSAL_WITHHELD,
  planFiledResponse,
  planProjectResponse,
} from "./plan-proposal";
import {
  completeFiledPlanSteps,
  markProposalWithheldSteps,
  planFilingHeldSteps,
  withholdPlanSteps,
} from "./plan-steps";
import { SPLIT_REJECT, SPLIT_WITHHELD, withholdSplitSteps } from "./issue-split";
import { slackRouted } from "./slack-route";
import { parseRemainingParts, type FiledSubIssue } from "../core";

/** What `linear.evidence` rows need to upload a Closeout file: the transfer and the store root. */
export type EvidenceUploads = { files: LinearFileTransfer } & EvidenceStorage;

const KINDS = new Set<ActivityKind>(["thought", "action", "elicitation", "response", "error"]);

/**
 * Deliver `linear` outbox rows to the tracker.
 * `activity` posts progress. `linear.catchup` runs the poller.
 * `linear.evidence` uploads a Closeout file for a visual review question.
 */
export async function deliverLinearOutbox(
  message: OutboxRow,
  tracker: TrackerAdapter,
  catchUp: () => Promise<void>,
  context?: OutboxDeliveryContext,
  store?: Db,
  uploads?: EvidenceUploads,
  workspaceDetail?: () => LinearSessionDetail,
  publicUrl?: string,
  now = Date.now(),
  publishable?: () => Promise<boolean>,
  plans?: PlanPublication,
): Promise<void> {
  context?.signal.throwIfAborted();
  const fence = context?.isCurrentSteps;
  const reconcile = store !== undefined && tracker.supportsActivityReconciliation === true;
  const ack =
    isRecord(message.payload) && message.payload["webhookAcknowledgement"] === true
      ? message.payload
      : null;
  const previouslyPrepared = ack?.["acknowledgementPrepared"] === true;
  const prepare = reconcile || ack !== null;
  if (context && !(fence && prepare) && !(await context.isCurrent()))
    throw new Error("Linear delivery superseded by a session fence.");
  if (store && prepare) {
    const unprepared = message;
    const createdAt = ack?.["acknowledgementCreatedAt"];
    const body =
      ack && !previouslyPrepared
        ? acknowledgementBody(typeof createdAt === "number" ? createdAt : null, now)
        : undefined;
    const prepared = await store.run(function* (q) {
      if (fence && !(yield* fence(q))) return null;
      return yield* prepareLinearActivitySteps(q, unprepared, body);
    });
    if (prepared === null) throw new Error("Linear delivery superseded by a session fence.");
    message = prepared;
  }
  const orderingKey = message.orderingKey;
  const payload = isRecord(message.payload) ? message.payload : {};
  const options = {
    ...(context ? { signal: context.signal, isCurrent: context.isCurrent } : {}),
    ...(message.attempts > 1 || previouslyPrepared ? { reconcile: true } : {}),
  };
  if (message.op === "linear.intake_stop_comment") {
    const { id, issueId, body } = payload;
    if (
      typeof id !== "string" ||
      typeof issueId !== "string" ||
      typeof body !== "string" ||
      !tracker.createIssueComment
    )
      throw new Error("Linear issue comment is unavailable.");
    return tracker.createIssueComment({ id, issueId, body }, options);
  }
  if (message.op === "linear.attachment") {
    if (!tracker.createIssueAttachment) throw new Error("Linear issue attachments are unavailable");
    const id = readString(payload, "id");
    const issueId = readString(payload, "issueId");
    const title = readString(payload, "title");
    const url = readString(payload, "url");
    if (!id || !issueId || !title || !url)
      throw new Error("Issue attachment is missing required fields");
    const evidenceId = readString(payload, "evidenceId");
    if (evidenceId && !store) throw new Error("Evidence attachment needs the database");
    const evidence =
      evidenceId && store ? await store.run((q) => getEvidenceSteps(q, evidenceId)) : null;
    const subtitle = readString(payload, "subtitle");
    await tracker.createIssueAttachment(
      {
        id,
        issueId,
        title,
        ...(subtitle ? { subtitle } : {}),
        url: evidence?.assetUrl ?? url,
        ...(evidenceId || payload["evidence"] === true ? { evidence: true } : {}),
      },
      options,
    );
    if (store && evidence) {
      for (const row of await store.run((q) => listOutboxSteps(q, orderingKey ?? undefined))) {
        const old = row.payload as Record<string, unknown>;
        if (
          row.op === "linear.attachment" &&
          old.itemId === payload.itemId &&
          old.evidenceId &&
          old.headCommit !== evidence.headCommit &&
          row.id < message.id &&
          row.status === "sent"
        ) {
          if (!tracker.deleteIssueAttachment)
            throw new Error("Evidence attachment replacement is unavailable");
          await tracker.deleteIssueAttachment(String(old.id), options);
        }
      }
    }
    return;
  }
  if (message.op === "linear.repository_label") {
    if (!tracker.addRepositoryLabel) throw new Error("Linear repository labels are unavailable");
    const issueId = readString(payload, "issueId");
    const repository = readString(payload, "repository");
    if (!issueId || !repository) throw new Error("Repository label is missing required fields");
    return tracker.addRepositoryLabel({ issueId, repository }, options);
  }
  if (message.op === "linear.sub_issues") {
    if (!store) throw new Error("Sub-issue filing needs the database");
    return fileSubIssues(message, payload, tracker, store, options, plans);
  }
  if (message.op === "linear.plan_project") {
    if (!store) throw new Error("Project filing needs the database");
    return filePlanProject(payload, tracker, store, options, plans);
  }
  if (message.op === "linear.split") {
    if (!store) throw new Error("Split filing needs the database");
    return fileSplit(payload, tracker, store, options, plans);
  }
  if (message.op === "linear.remaining_issues") {
    if (!tracker.createSubIssues) throw new Error("Linear sub-issue creation is unavailable");
    const filed = await tracker.createSubIssues(remainingIssuesRequest(message, payload), options);
    if (store) await startSubIssues(filed, readString(payload, "itemId"), tracker, store, options);
    return;
  }
  if (message.op === "activity") {
    const sessionId = readString(payload, "sessionId") ?? orderingKey ?? "";
    const key = message.idempotencyKey;
    if (store && !/^(command:stop:|risk-approval:(?:decided|reply):|paws-answer:)/.test(key)) {
      const waiting = await store.run(function* (q) {
        if (!(yield* sentOpenElicitationSteps(q, sessionId))) return false;
        const answerEvent = /^(?:link-ask-reply:|turn:ack:)(.+)$/.exec(key)?.[1];
        return !answerEvent || !(yield* questionEventConsumedSteps(q, sessionId, answerEvent));
      });
      if (waiting)
        throw new OutboxQuestionHold(
          payload.ephemeral === true && (payload.kind === "thought" || payload.kind === "action"),
        );
    }
    const closeoutKeepalive =
      payload.kind === "thought" &&
      payload.ephemeral === true &&
      message.idempotencyKey.startsWith(CLOSEOUT_KEEPALIVE_PREFIX);
    const terminal =
      (payload.kind === "response" && AFTER_PULL_REQUEST_RESPONSE.test(message.idempotencyKey)) ||
      (payload.kind === "thought" && AFTER_PULL_REQUEST_THOUGHT.test(message.idempotencyKey));
    if (
      store &&
      !terminal &&
      !(await store.run((q) =>
        canReportProgressSteps(
          q,
          orderingKey ?? "",
          message.generation ?? 0,
          message.id,
          closeoutKeepalive,
        ),
      ))
    )
      return;
    if (store && (workspaceDetail || closeoutKeepalive)) {
      const chosen = await store.run((q) => sessionDelegatorDetailSteps(q, orderingKey ?? ""));
      const level = isLinearSessionDetail(chosen) ? chosen : (workspaceDetail?.() ?? "standard");
      if (!activityPosts(level, String(payload.kind), message.idempotencyKey)) return;
    }
    const held =
      store &&
      payload.kind === "response" &&
      !FINAL_RESPONSE.test(message.idempotencyKey) &&
      (await store.run((q) =>
        sessionAwaitsFinishSteps(q, orderingKey ?? "", message.generation ?? 0, message.id),
      ));
    const shown = held ? { ...payload, kind: "thought" } : payload;
    // A body from runs with Connections reads posts only while they still pass; the tracker asks
    // again through isCurrent after its reconciliation lookup, just before it creates the activity.
    if (publishable && !(await publishable())) return;
    const gated = publishable
      ? {
          ...options,
          isCurrent: async () =>
            (!options.isCurrent || (await options.isCurrent())) && (await publishable()),
        }
      : options;
    const mirrored = store ? await mirrorToSlack(store, message, payload) : false;
    if (mirrored) return postActivity(message, slackRouted(message, shown), tracker, gated);
    if (terminal && store && publicUrl && Array.isArray(payload["proof"])) {
      const proof = await store.run((q) =>
        evidenceMarkdownSteps(
          q,
          payload["proof"] as unknown[],
          publicUrl,
          PULL_REQUEST_PROOF_LIMIT,
        ),
      );
      const body = readString(shown, "body");
      if (body && proof.length) shown.body = proofParagraph(body, proof);
    }
    return postActivity(message, shown, tracker, gated);
  }
  if (message.op === "linear.evidence") {
    if (!store) throw new Error("Evidence delivery needs the database");
    return uploadEvidence(message, payload, store, uploads, options);
  }
  if (message.op.startsWith("linear.session.")) {
    return postSession(payload, tracker, options);
  }
  if (message.op === "elicitation") {
    if (store && plans)
      Object.assign(payload, await withheldProposal(store, payload, plans.publishable));
    if (
      store &&
      !(await store.run((q) =>
        canReportProgressSteps(q, orderingKey ?? "", message.generation ?? 0, message.id),
      )) &&
      !(await store.run((q) =>
        askedQuestionOpenSteps(q, orderingKey ?? "", readString(payload, "questionId") ?? ""),
      ))
    )
      return;
    if (store && (await mirrorToSlack(store, message, payload)))
      return postActivity(message, slackRouted(message, payload), tracker, options);
    const questionId = readString(payload, "questionId");
    const askUrl =
      questionId && message.idempotencyKey === `question:${questionId}` ? publicUrl : undefined;
    return postElicitation(payload, tracker, options, store, askUrl);
  }
  if (message.op === "status") {
    return postStatus(payload, tracker, options);
  }
  if (message.op === "catchup" || message.op === "linear.catchup") {
    return catchUp();
  }
  throw new Error(`unknown linear outbox op ${message.op}`);
}

async function mirrorToSlack(
  store: Db,
  message: OutboxRow,
  payload: Record<string, unknown>,
): Promise<boolean> {
  const key = message.idempotencyKey;
  if (key.startsWith("linear-link-ask:")) return false;
  const kind: SlackTaskUpdateKind | null =
    message.op === "elicitation"
      ? "question"
      : payload.kind === "response" || payload.kind === "error"
        ? payload.kind
        : payload.kind === "thought" && key.startsWith("update:")
          ? "update"
          : null;
  const sessionId = readString(payload, "sessionId") ?? message.orderingKey;
  const text = readString(payload, "body") ?? readString(payload, "text");
  if (!kind || !sessionId || !text || payload.answeredInSlack === true) return false;
  const questionId = readString(payload, "questionId");
  const fence = { generation: message.generation ?? 0, stop: message.delivery === "stop" };
  return store.transaction(function* (q) {
    const asked = questionId ? yield* getQuestionSteps(q, questionId) : null;
    const itemId = readString(payload, "itemId") ?? asked?.itemId;
    if (!itemId) return false;
    const update = { sessionId, itemId, key, kind, text, fence, asked, sourceId: message.id };
    return yield* slackTaskUpdateSteps(q, update, Date.now());
  });
}

const FINAL_RESPONSE = /^(pull-request-ready:|merged:|closed:|command:stop:)/;

async function startSubIssues(
  filed: readonly FiledSubIssue[],
  itemId: string | null,
  tracker: TrackerAdapter,
  store: Db,
  options?: TrackerRequestOptions,
): Promise<void> {
  if (!tracker.createSessionOnIssue) throw new Error("Linear issue sessions are unavailable");
  const creatorId = itemId ? await store.run((q) => delegatedLinearUserIdSteps(q, itemId)) : null;
  for (const issue of filed) {
    if (await store.run((q) => latestOpenIssueSessionSteps(q, issue.id))) continue;
    const session = await tracker.createSessionOnIssue({ issueId: issue.id }, options);
    await store.transaction((q) =>
      ensureLinearSessionSteps(q, { sessionId: session.id, issueId: issue.id, creatorId }),
    );
  }
}

/**
 * File an approved plan, then queue the one response that lists what was filed.
 * The tracker call is idempotent per approval question, and the recorded result
 * stops a retried row from calling it again.
 */
async function fileSubIssues(
  message: OutboxRow,
  payload: Record<string, unknown>,
  tracker: TrackerAdapter,
  store: Db,
  options?: TrackerRequestOptions,
  plans?: PlanPublication,
): Promise<void> {
  if (!tracker.createSubIssues) throw new Error("Linear sub-issue creation is unavailable");
  const questionId = readString(payload, "questionId");
  const sessionId = readString(payload, "sessionId") ?? message.orderingKey;
  const proposal = questionId ? await store.run((q) => getPlanProposalSteps(q, questionId)) : null;
  if (!questionId || !sessionId || !proposal)
    throw new Error("Sub-issue filing is missing its approved proposal");
  if (!proposal.filed && (await planWithheld(store, plans, proposal.itemId, sessionId, questionId)))
    return;
  const filed =
    proposal.filed ??
    (await tracker.createSubIssues(
      {
        key: questionId,
        parentIssueId: proposal.parentIssueId,
        drafts: proposal.drafts,
        repository: proposal.repository,
      },
      options,
    ));
  const recorded = await store.transaction(function* (q) {
    const saved = yield* recordPlanFiledSteps(q, questionId, filed, Date.now());
    yield* completeFiledPlanSteps(q, proposal.itemId, questionId, sessionId, Date.now());
    return saved;
  });
  await plans?.completed(proposal.itemId);
  await store.transaction((q) =>
    enqueueOutboxOnceSteps(q, {
      target: "linear",
      op: "activity",
      orderingKey: sessionId,
      idempotencyKey: `plan-filed:${questionId}`,
      payload: {
        sessionId,
        questionId,
        kind: "response",
        body: planFiledResponse(
          readString(payload, "identifier") ?? "the issue",
          recorded.filed ?? filed,
        ),
      },
    }),
  );
}

export type PlanPublication = {
  publishable: (itemId: string) => Promise<boolean>;
  completed: (itemId: string) => Promise<void>;
};

async function planWithheld(
  store: Db,
  plans: PlanPublication | undefined,
  itemId: string,
  sessionId: string,
  questionId: string,
): Promise<boolean> {
  if (await store.run((q) => planFilingHeldSteps(q, itemId, sessionId, questionId))) return true;
  if (!plans || (await plans.publishable(itemId))) return false;
  await store.transaction(function* (q) {
    if (yield* withholdPlanSteps(q, itemId, sessionId, Date.now())) return;
    yield* enqueueOutboxOnceSteps(q, {
      target: "linear",
      op: "activity",
      orderingKey: sessionId,
      idempotencyKey: `plan-withheld:${itemId}`,
      payload: { sessionId, itemId, kind: "response", body: PLAN_WITHHELD },
    });
  });
  return true;
}

async function withheldProposal(
  store: Db,
  payload: Record<string, unknown>,
  publishable: (itemId: string) => Promise<boolean>,
): Promise<Record<string, unknown>> {
  const questionId = readString(payload, "questionId");
  const asked = questionId ? await store.run((q) => getQuestionSteps(q, questionId)) : null;
  if (!asked || (asked.kind !== "plan-approval" && asked.kind !== "split")) return {};
  const options = asked.kind === "plan-approval" ? [] : [SPLIT_REJECT];
  if (asked.body === PROPOSAL_WITHHELD) return { body: PROPOSAL_WITHHELD, options };
  if (await publishable(asked.itemId)) return {};
  await store.transaction(function* (q) {
    if (asked.kind === "plan-approval") yield* markProposalWithheldSteps(q, asked.id);
    else yield* withholdSplitSteps(q, asked.id);
    yield* redactQuestionSteps(q, asked.id, PROPOSAL_WITHHELD, options);
  });
  return { body: PROPOSAL_WITHHELD, options };
}

async function filePlanProject(
  payload: Record<string, unknown>,
  tracker: TrackerAdapter,
  store: Db,
  options?: TrackerRequestOptions,
  plans?: PlanPublication,
): Promise<void> {
  if (!tracker.createPlanProject) throw new Error("Linear project creation is unavailable");
  const questionId = readString(payload, "questionId");
  const sessionId = readString(payload, "sessionId");
  const proposal = questionId ? await store.run((q) => getPlanProposalSteps(q, questionId)) : null;
  const project = proposal?.project;
  if (!questionId || !sessionId || !proposal || !project)
    throw new Error("Project filing is missing its approved proposal");
  if (await planWithheld(store, plans, proposal.itemId, sessionId, questionId)) return;
  const filed =
    proposal.filed && proposal.projectFiled
      ? proposal.projectFiled
      : await tracker.createPlanProject(
          {
            key: questionId,
            placeholderIssueId: proposal.parentIssueId,
            project,
            drafts: proposal.drafts,
            repository: proposal.repository,
            filed: proposal.projectFiled,
            saved: (progress) => recordPlanProjectProgress(store, questionId, progress),
          },
          options,
        );
  await store.transaction(function* (q) {
    yield* recordPlanFiledSteps(q, questionId, filed.issues, Date.now());
    yield* completeFiledPlanSteps(q, proposal.itemId, questionId, sessionId, Date.now());
  });
  await plans?.completed(proposal.itemId);
  const first =
    payload["delegate"] === true && (!plans || (await plans.publishable(proposal.itemId)))
      ? filed.issues[0]
      : undefined;
  if (first) {
    if (!tracker.delegatePlanIssue) throw new Error("Linear delegation is unavailable");
    await tracker.delegatePlanIssue(first.id, options);
  }
  await store.transaction((q) =>
    enqueueOutboxOnceSteps(q, {
      target: "linear",
      op: "activity",
      orderingKey: sessionId,
      idempotencyKey: `plan-filed:${questionId}`,
      payload: {
        sessionId,
        questionId,
        kind: "response",
        body: planProjectResponse({ name: project.name, url: filed.url }, filed.issues, first),
      },
    }),
  );
}

async function fileSplit(
  payload: Record<string, unknown>,
  tracker: TrackerAdapter,
  store: Db,
  options?: TrackerRequestOptions,
  plans?: PlanPublication,
): Promise<void> {
  if (!tracker.createSubIssues) throw new Error("Linear sub-issue creation is unavailable");
  const splitId = readString(payload, "splitId");
  const sessionId = readString(payload, "sessionId");
  const split = splitId ? await store.run((q) => getIssueSplitSteps(q, splitId)) : null;
  if (!split || !sessionId) throw new Error("Split filing is missing its proposal");
  if (plans && !(await plans.publishable(split.itemId))) {
    await store.transaction((q) =>
      enqueueOutboxOnceSteps(q, {
        target: "linear",
        op: "activity",
        orderingKey: sessionId,
        idempotencyKey: `split-withheld:${split.id}`,
        payload: { sessionId, itemId: split.itemId, kind: "response", body: SPLIT_WITHHELD },
      }),
    );
    return;
  }
  const filed = await tracker.createSubIssues(
    {
      key: `split:${split.id}`,
      parentIssueId: split.parentIssueId,
      drafts: split.drafts,
      repository: split.repository,
      delegate: true,
      blocksParent: true,
    },
    options,
  );
  await store.transaction((q) => recordSplitFiledSteps(q, split.id, filed, Date.now()));
  await startSubIssues(filed, split.itemId, tracker, store, options);
  const links = filed.map((issue) =>
    issue.url ? `[${issue.identifier}](<${issue.url}>)` : issue.identifier,
  );
  await store.transaction((q) =>
    enqueueOutboxOnceSteps(q, {
      target: "linear",
      op: "activity",
      orderingKey: sessionId,
      idempotencyKey: `split-filed:${split.id}`,
      payload: {
        sessionId,
        itemId: split.itemId,
        kind: "response",
        body: `Split ${split.parentIdentifier} into ${links.join(", ")}. They block ${split.parentIdentifier} and are delegated to Paws; ${split.parentIdentifier} is Done when every one of them merges.`,
      },
    }),
  );
}

function remainingIssuesRequest(message: OutboxRow, payload: Record<string, unknown>) {
  const itemId = readString(payload, "itemId");
  const issueId = readString(payload, "issueId");
  const identifier = readString(payload, "identifier");
  const pullUrl = readString(payload, "pullUrl");
  if (!itemId || !issueId || !identifier || !pullUrl)
    throw new Error("Left-for-later filing is missing its merged item");
  return {
    key: message.idempotencyKey,
    parentIssueId: issueId,
    repository: readString(payload, "repository"),
    delegate: true,
    drafts: parseRemainingParts(payload["parts"]).map((part) => ({
      title: part.title,
      description: `${part.scope}\n\nContinues ${identifier}, whose pull request merged: ${pullUrl}`,
      acceptanceCriteria: ["Everything the scope above lists is done"],
      blockedBy: [],
    })),
  };
}

async function postActivity(
  message: OutboxRow,
  payload: Record<string, unknown>,
  tracker: TrackerAdapter,
  options?: TrackerRequestOptions,
): Promise<void> {
  const sessionId = readString(payload, "sessionId") ?? message.orderingKey;
  const body = readString(payload, "body") ?? readString(payload, "text");
  if (sessionId === null || sessionId.length === 0) throw new Error("activity has no session");
  if (body === null) throw new Error("activity has no body");
  const kind = readKind(payload["kind"]);
  if (kind === null) throw new Error("activity has no valid kind");
  const id = optionalString(payload, "id");
  const action = readAction(payload["action"]);
  const ephemeral = payload["ephemeral"];
  if (ephemeral !== undefined && typeof ephemeral !== "boolean") {
    throw new Error("activity ephemeral must be a boolean");
  }
  if (ephemeral && kind !== "thought" && kind !== "action")
    throw new Error("Only thought and action activities can be ephemeral");
  if (action && kind !== "action") throw new Error("Structured details require an action");
  const update = {
    sessionId,
    kind,
    body,
    ...(id === undefined ? {} : { id }),
    ...(action === undefined ? {} : { action }),
    ...(ephemeral === undefined ? {} : { ephemeral }),
  };
  const session = isRecord(payload["session"]) ? readSessionUpdate(payload["session"]) : null;
  if (session && tracker.postProgressWithSession)
    return tracker.postProgressWithSession(update, session, options);
  await tracker.postProgress(update, options);
  if (session) await sendSessionUpdate(session, tracker, options);
}

/**
 * Uploads the evidence file once and keeps its asset URL on the evidence row, so a visual review
 * question can embed it. A failed upload throws for the outbox to retry; the last attempt gives
 * up and the question links to Paws. Nothing is posted: Closeout posts one thought per check.
 */
async function uploadEvidence(
  message: OutboxRow,
  payload: Record<string, unknown>,
  store: Db,
  uploads: EvidenceUploads | undefined,
  options: TrackerRequestOptions,
): Promise<void> {
  const evidenceId = readString(payload, "evidenceId");
  if (!evidenceId) throw new Error("Evidence upload is missing its evidence id");
  const evidence = await store.run((q) => getEvidenceSteps(q, evidenceId));
  if (evidence === null) throw new Error("Evidence upload has no evidence row");
  if (evidence.assetUrl) return;
  try {
    if (!uploads) throw new Error("Linear file uploads are unavailable");
    const bytes = await readEvidenceBytes(store, uploads, evidence.id);
    if (
      bytes.byteLength !== evidence.sizeBytes ||
      createHash("sha256").update(bytes).digest("hex") !== evidence.sha256
    )
      throw new Error("Evidence file integrity check failed");
    const uploaded = await uploads.files.upload({
      filename: evidence.displayName,
      contentType: evidence.mediaType,
      bytes,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    await store.run((q) => setEvidenceAssetUrlSteps(q, evidence.id, uploaded.assetUrl));
  } catch (error) {
    options.signal?.throwIfAborted();
    if (message.attempts < message.maxAttempts) throw error;
    journalCaught(error, "dispatch.postEvidence.readFile", null, "optional file may be absent");
  }
}

async function postElicitation(
  payload: Record<string, unknown>,
  tracker: TrackerAdapter,
  requestOptions?: TrackerRequestOptions,
  store?: Db,
  publicUrl?: string,
): Promise<void> {
  const sessionId = readString(payload, "sessionId");
  let body =
    payload["evidence"] !== undefined && store
      ? await store.run((q) => reviewBodySteps(q, payload["evidence"], payload["carried"]))
      : readString(payload, "body");
  if (sessionId === null || body === null)
    throw new Error("elicitation is missing session or body");
  const questionId = readString(payload, "questionId");
  if (store && publicUrl && questionId) {
    const screenshots = await store.run(function* (q) {
      if ((yield* getQuestionSteps(q, questionId))?.reason !== "link:screenshots") return [];
      const review = yield* getVisualReviewSteps(q, questionId);
      if (!review) return [];
      const carried = new Set(review.carried.map((entry) => entry.evidenceId));
      return yield* evidenceMarkdownSteps(
        q,
        review.evidenceIds.filter((id) => !carried.has(id)),
        publicUrl,
      );
    });
    body = [body, ...screenshots].join("\n\n");
  }
  const options = readOptions(payload["options"]);
  const id = optionalString(payload, "id");
  const auth = readAuth(payload["auth"]);
  await tracker.askQuestion(
    {
      sessionId,
      body,
      ...(questionId === null ? {} : { questionId }),
      ...(id === undefined ? {} : { id }),
      ...(auth === undefined ? {} : { auth }),
      ...(options.length > 0 ? { options } : {}),
    },
    requestOptions,
  );
}

function* evidenceMarkdownSteps(
  q: Q,
  ids: readonly unknown[],
  publicUrl: string,
  limit = Infinity,
): Steps<string[]> {
  const files: string[] = [];
  for (const id of ids) {
    const row = typeof id === "string" ? yield* getEvidenceSteps(q, id) : null;
    if (!row) continue;
    const link = evidenceFileUrl(publicUrl, row.id);
    const label = row.displayName.replace(/[\\[\]]/g, "\\$&");
    const asset = limit > 0 && inlineEvidenceImage(row) && row.assetUrl;
    if (asset) limit--;
    files.push(asset ? `[![${label}](<${asset}>)](<${link}>)` : `[${label}](<${link}>)`);
  }
  return files;
}

/**
 * A visual review runs after the session's `linear.evidence` rows, so the files it shows have
 * their Linear uploads by now. A file without one is shown as its Paws link.
 */
function* reviewBodySteps(q: Q, value: unknown, carried: unknown): Steps<string> {
  if (!Array.isArray(value)) throw new Error("visual review evidence must be an array");
  const file = function* (entry: unknown) {
    const id = isRecord(entry) ? readString(entry, "id") : null;
    const link = isRecord(entry) ? readString(entry, "link") : null;
    if (id === null || link === null) throw new Error("visual review evidence needs id and link");
    const row = yield* getEvidenceSteps(q, id);
    if (row === null) throw new Error("Visual review has no evidence row");
    return {
      displayName: row.displayName,
      link,
      ...(row.assetUrl ? { assetUrl: row.assetUrl } : {}),
    };
  };
  const files = [];
  for (const entry of value) {
    const shown = yield* file(entry);
    const approved = isRecord(entry) ? entry["approved"] : undefined;
    files.push({
      ...shown,
      ...(approved === undefined ? {} : { approved: yield* file(approved) }),
    });
  }
  const names: string[] = [];
  for (const id of Array.isArray(carried) ? carried : []) {
    const row = typeof id === "string" ? yield* getEvidenceSteps(q, id) : null;
    if (row) names.push(row.displayName);
  }
  return visualReviewBody(files, names);
}

async function postSession(
  payload: Record<string, unknown>,
  tracker: TrackerAdapter,
  options?: TrackerRequestOptions,
): Promise<void> {
  await sendSessionUpdate(readSessionUpdate(payload), tracker, options);
}

async function sendSessionUpdate(
  update: SessionUpdate,
  tracker: TrackerAdapter,
  options?: TrackerRequestOptions,
): Promise<void> {
  if (!tracker.updateSession) throw new Error("Tracker does not support session updates");
  const signal = AbortSignal.any([
    ...(options?.signal ? [options.signal] : []),
    AbortSignal.timeout(5000),
  ]);
  await tracker.updateSession(update, { ...options, signal });
}

function readSessionUpdate(payload: Record<string, unknown>): SessionUpdate {
  const sessionId = readString(payload, "sessionId");
  if (sessionId === null) throw new Error("session update requires a session");
  const update: SessionUpdate = { sessionId };
  if (payload.plan !== undefined) {
    if (!Array.isArray(payload.plan)) throw new Error("session plan must be an array");
    update.plan = payload.plan.map((step): SessionPlanStep => {
      if (
        !isRecord(step) ||
        typeof step.content !== "string" ||
        !["pending", "inProgress", "completed", "canceled"].includes(String(step.status))
      ) {
        throw new Error("session plan requires content and status");
      }
      return { content: step.content, status: step.status as SessionPlanStep["status"] };
    });
  }
  if (payload.summary !== undefined) {
    if (payload.summary !== null && typeof payload.summary !== "string")
      throw new Error("session summary must be text or null");
    update.summary = payload.summary;
  }
  for (const field of ["externalUrls", "addedExternalUrls"] as const) {
    if (payload[field] === undefined) continue;
    if (!Array.isArray(payload[field])) throw new Error("session links must be an array");
    update[field] = payload[field].map((entry): SessionUrl => {
      if (!isRecord(entry) || typeof entry.label !== "string" || typeof entry.url !== "string")
        throw new Error("session links require label and URL");
      return { label: entry.label, url: entry.url };
    });
  }
  if (payload.removedExternalUrls !== undefined) {
    if (
      !Array.isArray(payload.removedExternalUrls) ||
      payload.removedExternalUrls.some((url) => typeof url !== "string")
    )
      throw new Error("removed session links must be an array of URLs");
    update.removedExternalUrls = [...payload.removedExternalUrls];
  }
  return update;
}

async function postStatus(
  payload: Record<string, unknown>,
  tracker: TrackerAdapter,
  options?: TrackerRequestOptions,
): Promise<void> {
  const linearIssueId = readString(payload, "linearIssueId");
  const stateType = readString(payload, "stateType");
  if (linearIssueId === null || !isStateType(stateType)) {
    throw new Error("status update is missing an issue or state");
  }
  await tracker.setStatus({ linearIssueId, stateType }, options);
}

function readKind(value: unknown): ActivityKind | null {
  return typeof value === "string" && KINDS.has(value as ActivityKind)
    ? (value as ActivityKind)
    : null;
}

function readOptions(value: unknown): (string | SelectOption)[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error("elicitation options must be an array");
  return value.map((option) => {
    if (typeof option === "string" && option.trim().length > 0) return option;
    if (isRecord(option)) {
      const label = optionalString(option, "label");
      const optionValue = readString(option, "value");
      if (optionValue !== null)
        return { value: optionValue, ...(label === undefined ? {} : { label }) };
    }
    throw new Error("elicitation options must be strings or label/value choices");
  });
}

function readAction(value: unknown): ActionDetails | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw new Error("activity action must be structured");
  const action = readString(value, "action");
  const parameter = value["parameter"];
  const result = value["result"];
  if (
    action === null ||
    typeof parameter !== "string" ||
    (result !== undefined && typeof result !== "string")
  ) {
    throw new Error("activity action requires action and parameter strings");
  }
  return { action, parameter, ...(result === undefined ? {} : { result }) };
}

function readAuth(value: unknown): AuthSignal | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw new Error("elicitation auth must be structured");
  const url = readString(value, "url");
  if (url === null) throw new Error("elicitation auth requires a URL");
  const userId = optionalString(value, "userId");
  const providerName = optionalString(value, "providerName");
  return {
    url,
    ...(userId === undefined ? {} : { userId }),
    ...(providerName === undefined ? {} : { providerName }),
  };
}

function optionalString(record: Record<string, unknown>, key: string): string | undefined {
  if (record[key] === undefined) return undefined;
  const value = readString(record, key);
  if (value === null) throw new Error(`${key} must be a nonempty string`);
  return value;
}

function isStateType(value: string | null): value is "started" | "completed" | "canceled" {
  return value === "started" || value === "completed" || value === "canceled";
}

function readString(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  return typeof value === "string" && value.length > 0 ? value : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

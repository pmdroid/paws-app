import { delegatorSteps } from "./linear-tools";
import {
  deliverUntrustedFeedbackComment,
  UNTRUSTED_FEEDBACK_COMMENT_OP,
} from "./untrusted-feedback";
import { journalCaught } from "../journal";
import { acknowledgementBody, planProjectIssueId, subIssueId } from "../linear";
import type {
  AuthSignal,
  LinearFileTransfer,
  TrackerAdapter,
  TrackerRequestOptions,
} from "../linear";
import type { OutboxRow, OutboxDeliveryContext } from "../db";
import {
  askedQuestionOpenSteps,
  getEvidenceSteps,
  getWorkItemSteps,
  getPlanProposalSteps,
  getIssueSplitSteps,
  reconcileLinearPartsSteps,
  inheritPersonMergeSteps,
  prepareLinearActivitySteps,
  setEvidenceAssetUrlSteps,
  listOutboxSteps,
  outboxKeyExistsSteps,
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
import {
  AFTER_PULL_REQUEST_RESPONSE,
  AFTER_PULL_REQUEST_THOUGHT,
  activityPosts,
  canReportProgressSteps,
  CLOSEOUT_KEEPALIVE_PREFIX,
} from "./activity-policy";
import { evidenceFileUrl, inlineEvidenceImage, PULL_REQUEST_PROOF_LIMIT } from "./artifacts";
import { startSplitSteps } from "./issue-split";
import { keepLeftForLaterSteps } from "./left-for-later";
import { proofParagraph } from "./pull-request-response";
import { planDecision } from "./plan-proposal";
import { savePlanStepsInPaws } from "./plan-steps";
import {
  parseRemainingParts,
  remainingPartDrafts,
  type ActionDetails,
  type ActivityKind,
  type SelectOption,
  type SessionPlanStep,
  type SessionUpdate,
  type SessionUrl,
} from "../core";

export type EvidenceUploads = { files: LinearFileTransfer } & EvidenceStorage;

const KINDS = new Set<ActivityKind>(["thought", "action", "elicitation", "response", "error"]);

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
  if (message.op === UNTRUSTED_FEEDBACK_COMMENT_OP)
    return deliverUntrustedFeedbackComment(payload, tracker, options, store, publicUrl, now);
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
  if (message.op === "linear.sub_issues" || message.op === "linear.plan_project") {
    const id = readString(payload, "questionId");
    if (!store || !id || !tracker.existingIssueIds) throw new Error("Cannot verify approved plan");
    const plan = await store.run((q) => getPlanProposalSteps(q, id));
    if (!plan) throw new Error("Missing plan");
    const issueId = plan.project ? planProjectIssueId : subIssueId;
    const recorded = plan.filed ?? plan.projectFiled?.issues;
    const ids = plan.drafts.map((_, index) => recorded?.[index]?.id ?? issueId(id, index));
    const existing = await tracker.existingIssueIds(ids, options);
    return store.transaction(function* (q) {
      if (fence && !(yield* fence(q))) throw new Error("Plan superseded");
      if (yield* outboxKeyExistsSteps(q, `plan-filed:${id}`)) return;
      const proposal = yield* getPlanProposalSteps(q, id);
      const question = yield* getQuestionSteps(q, id);
      if (!question || !proposal || question.itemId !== readString(payload, "itemId"))
        throw new Error("Missing approved plan");
      if (
        question.status !== "answered" ||
        question.kind !== "plan-approval" ||
        question.sessionId !== readString(payload, "sessionId")
      )
        throw new Error("Plan approval is not current");
      const answer = question.answer ?? "";
      const decision = planDecision(answer, proposal.drafts.length, !!proposal.project);
      if (decision === "create" || decision === "create-delegate")
        yield* savePlanStepsInPaws(q, question, proposal, now, { ids, existing });
    });
  }
  if (message.op === "linear.split") {
    if (!store) throw new Error("Split filing needs the database");
    return fileSplit(payload, tracker, store, options, fence);
  }
  if (message.op === "linear.remaining_issues") {
    const itemId = readString(payload, "itemId");
    if (!store || !itemId) throw new Error("Missing origin for remaining work");
    const request = remainingIssuesRequest(message, payload);
    if (!tracker.existingIssueIds) throw new Error("Cannot check previously filed issues.");
    const ids = request.drafts.map((_, i) => subIssueId(request.key, i));
    const alreadyFiled = await tracker.existingIssueIds(ids, options);
    const drafts = request.drafts.filter((_, i) => !alreadyFiled.has(subIssueId(request.key, i)));
    if (!drafts.length) return;
    return store.transaction(function* (q) {
      if (fence && !(yield* fence(q))) throw new Error("Remaining work was superseded.");
      const item = yield* getWorkItemSteps(q, itemId);
      if (!item || item.linearIssueId !== request.parentIssueId || item.state !== "merged")
        throw new Error("Missing merged origin for remaining work");
      if (yield* outboxKeyExistsSteps(q, `reply:remaining:${item.id}`)) return;
      yield* keepLeftForLaterSteps(() => now)(q, item, drafts);
    });
  }
  if (message.op === "activity") {
    const sessionId = readString(payload, "sessionId") ?? orderingKey ?? "";
    const key = message.idempotencyKey;
    if (
      store &&
      !/^(command:stop:|risk-approval:(?:decided|reply):|paws-answer:|prompt-refused:)/.test(key)
    ) {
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
    if (publishable && !(await publishable())) return;
    const gated = publishable
      ? {
          ...options,
          isCurrent: async () =>
            (!options.isCurrent || (await options.isCurrent())) && (await publishable()),
        }
      : options;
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
    if (
      publicUrl &&
      (key.startsWith("split-filed:") ||
        key.startsWith("merged:split:") ||
        key.startsWith("reply:remaining:") ||
        key.startsWith("plan-filed:")) &&
      typeof shown.body === "string"
    )
      shown.body = shown.body.replaceAll(
        "](</dashboard/",
        `](<${publicUrl.replace(/\/$/, "")}/dashboard/`,
      );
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

const FINAL_RESPONSE = /^(pull-request-ready:|merged:|closed:|command:stop:)/;

async function fileSplit(
  payload: Record<string, unknown>,
  tracker: TrackerAdapter,
  store: Db,
  options?: TrackerRequestOptions,
  fence?: OutboxDeliveryContext["isCurrentSteps"],
) {
  const splitId = readString(payload, "splitId");
  const split = splitId ? await store.run((q) => getIssueSplitSteps(q, splitId)) : null;
  if (!split || split.itemId !== readString(payload, "itemId"))
    throw new Error("Missing split proposal");
  if (split.filedAt !== null)
    return store.transaction(function* (q) {
      const item = yield* getWorkItemSteps(q, split.itemId, true);
      if (fence && !(yield* fence(q))) throw new Error("Split was superseded");
      if (
        !item ||
        item.sessionKey !== readString(payload, "sessionId") ||
        item.linearIssueId !== split.parentIssueId ||
        item.cancelRequested ||
        item.state !== "completed" ||
        (yield* delegatorSteps(q, item))?.workspaceId !== split.workspaceId
      )
        throw new Error("Split parent changed");
      yield* reconcileLinearPartsSteps(q, split.id, Date.now());
    });
  const parent = await tracker.loadEpic(split.parentIssueId);
  const ids = split.drafts.map((_, i) => subIssueId("split:" + split.id, i));
  if (!tracker.existingIssueIds) throw new Error("Cannot verify previously filed split parts");
  const filed = await tracker.existingIssueIds(ids, options);
  const earlier = ids.map((id) => {
    const sub = parent.subIssues.find((child) => child.linearIssueId === id);
    if (!sub && !filed.has(id)) return null;
    return { id, identifier: sub?.identifier ?? id, url: sub?.url ?? null };
  });
  if (options?.isCurrent && !(await options.isCurrent())) throw new Error("Split was superseded");
  await store.transaction(function* (q) {
    const item = yield* getWorkItemSteps(q, split.itemId, true);
    if (fence && !(yield* fence(q))) throw new Error("Split was superseded");
    if (yield* outboxKeyExistsSteps(q, `split-filed:${split.id}`)) return;
    if (
      !item ||
      item.sessionKey !== readString(payload, "sessionId") ||
      item.linearIssueId !== split.parentIssueId ||
      item.state !== "completed" ||
      item.cancelRequested
    )
      throw new Error("Split parent changed");
    if (earlier.some(Boolean))
      yield* inheritPersonMergeSteps(
        q,
        item,
        earlier.flatMap((s) => (s ? [s.id] : [])),
        Date.now(),
      );
    yield* startSplitSteps(q, split, item, Date.now(), earlier);
    if (earlier.some(Boolean)) yield* reconcileLinearPartsSteps(q, split.id, Date.now());
  });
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
    drafts: remainingPartDrafts(parseRemainingParts(payload["parts"]), identifier, pullUrl),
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

import { randomUUID } from "node:crypto";
import { JOB_KIND, RULE_FILE_CHOICE_CHANGED, riskLine } from "../core";
import {
  applyWorkCommandSteps,
  applyWorkItemEventSteps,
  deleteRiskFixSteps,
  emitJobReady,
  enqueueJobOnceSteps,
  enqueueOutboxOnceSteps,
  getCandidateRiskSteps,
  getRiskFixSteps,
  getWorkItemSteps,
  itemOwnerScopeRowSteps,
  listLinkAsksSteps,
  outsideOriginSteps,
  pawsWorkInWorkspaceSteps,
  openLinkAsksSteps,
  recordWaitSteps,
  saveCheckpointSteps,
  saveRiskFixSteps,
  workspaceMemberSteps,
  workspaceMemberUsable,
  workStartSteps,
  type CandidateRisk,
  type Db,
  type LinkAsk,
  type OutsideOrigin,
  type Q,
  type RiskFix,
  type Steps,
  type WorkItemRecord,
} from "../db";
import { journalCaught } from "../journal";
import type { RiskApproval } from "../merge";
import { acceptedVisualReviewsSteps, shortCommit } from "../questions";
import { isWorkspaceAdmin } from "../workspace";
import { askWithLinkSteps, closeLinkAsksOnHead, linkAskAvailable } from "./link-ask";

/* Invariant: Why Workspace › Merging shows the risk gate as off on a Paws without an https dashboard link. */
export const RISK_GATE_NEEDS_PUBLIC_URL =
  "The risk gate is off: a high-risk pull request is approved on the issue page in Paws, so it needs a dashboard link a person can open. Set PAWS_PUBLIC_URL to an https address. Until then high-risk pull requests merge like any other.";

export function riskGateOn(publicUrl: string | null | undefined): boolean {
  return linkAskAvailable(publicUrl);
}

export type FixRisk = { changed: string[]; paths: string[] };

/* Invariant: How a person's approval reached the head: of the head itself, of an earlier one with the same patch, of one that a fix came after, or of the same files in a check before the pull request. */
export type HumanApproval = { head: string; kind: "exact" | "same_patch" | "fix" | "check" };

/* Invariant: Whether head S may merge as far as its risk goes. A normal-tier head, or any head on a Paws whose risk gate is off, needs nothing. A head that changes a rule file, or an unclassified one, needs a person's approval of S in Paws, or of an earlier head with the same patch against main (`samePatch`), as after a rebase. A Linear reply never approves, so only `approve` decisions count. An approval that a person gave in a check counts too, when it was about every rule file that needs one and each still has the approved content. A pass that no person answered never counts. Work an external agent added through MCP, work Paws made from it, and work whose source Paws can't tell have no such shortcuts: whatever its tier and whether or not the gate is on, S merges only once a person approved S itself. No same patch, fix or check carries over to it. A fix Paws made after the latest approval (CI, a review, a comment) keeps that approval when none of the files the fix itself changed since the approved head needs a person. A fix is commits on top of the approved patch; a rebase that changed the patch is not one and asks. The comparison is recorded for S either way: it names the approved head and why the approval carried over, or the rule files the next ask lists. */
export async function riskApprovalFor(
  store: Db,
  input: {
    itemId: string;
    head: string;
    publicUrl: string | null | undefined;
    samePatch: (approved: string, base: string) => Promise<boolean>;
    fixRisk?: (approved: string, base: string) => Promise<FixRisk | null>;
    /* Invariant: What each path holds at the head, as a check's approval stores it. */
    contents?: (paths: readonly string[]) => Promise<ReadonlyMap<string, string>>;
    onHumanApproval?: (approval: HumanApproval) => void;
    journal?: (line: string) => void;
    now?: number;
  },
): Promise<RiskApproval> {
  const humanApproved = (head: string, kind: HumanApproval["kind"]) => {
    try {
      input.onHumanApproval?.({ head, kind });
    } catch (error) {
      journalCaught(
        error,
        "risk-approval.humanApprovalDisplay",
        input.itemId,
        undefined,
        input.journal,
      );
    }
  };
  if ((await store.run((q) => outsideOriginSteps(q, input.itemId))) !== null) {
    const approvals = await store.run((q) => riskApprovalsSteps(q, input.itemId));
    if (!approvals.some((ask) => ask.headCommit === input.head)) return "missing";
    humanApproved(input.head, "exact");
    return "approved";
  }
  if (!riskGateOn(input.publicUrl)) return "not_required";
  const risk = await store.run((q) => getCandidateRiskSteps(q, input.itemId, input.head));
  if (risk?.tier === "normal") return "not_required";
  const approvals = (await store.run((q) => listLinkAsksSteps(q, input.itemId))).filter(
    isRiskApproval,
  );
  const exact = approvals.find((ask) => ask.headCommit === input.head);
  if (exact) {
    humanApproved(exact.headCommit, "exact");
    return "approved";
  }
  if (risk === null) return "missing";
  for (const ask of approvals.toReversed())
    if (await input.samePatch(ask.headCommit, risk.base)) {
      humanApproved(ask.headCommit, "same_patch");
      return "approved";
    }
  const checked = await approvedInCheck(store, input, risk.paths);
  if (checked) {
    humanApproved(checked, "check");
    return "approved";
  }
  const latest = approvals.at(-1);
  if (latest === undefined || input.fixRisk === undefined) return "missing";
  const fix = await fixSinceApproval(store, {
    itemId: input.itemId,
    head: input.head,
    approved: latest,
    base: risk.base,
    fixRisk: input.fixRisk,
    now: input.now ?? Date.now(),
  });
  if (fix !== null && fix.paths.length === 0) {
    humanApproved(latest.headCommit, "fix");
    return "approved";
  }
  return "missing";
}

/* Security: One approval has to cover every file, so nobody approves a combination that they never saw. */
async function approvedInCheck(
  store: Db,
  input: Pick<Parameters<typeof riskApprovalFor>[1], "itemId" | "contents" | "journal">,
  paths: readonly string[],
): Promise<string | null> {
  if (!input.contents || paths.length === 0) return null;
  const given = (await store.run((q) => acceptedVisualReviewsSteps(q, input.itemId))).filter(
    (review) =>
      review.answeredBy !== null &&
      paths.every((path) => review.approval?.changes?.files.some((file) => file.path === path)),
  );
  if (given.length === 0) return null;
  try {
    const now = await input.contents(paths);
    const same = given.findLast((review) =>
      review.approval!.changes!.files.every(
        ({ path, content }) => !paths.includes(path) || now.get(path) === content,
      ),
    );
    return same?.headCommit ?? null;
  } catch (error) {
    journalCaught(error, "risk-approval.approvedInCheck", input.itemId, undefined, input.journal);
    return null;
  }
}

/* Security: Compares S with the approved ask and records the result. It runs on every read: which
 * rule files need a person comes from the repository's paws.yaml on main, which can change before
 * S merges, so a stored comparison is never trusted. A fix Paws cannot read drops any earlier
 * record of S.
 */
async function fixSinceApproval(
  store: Db,
  input: {
    itemId: string;
    head: string;
    approved: LinkAsk;
    base: string;
    fixRisk: (approved: string, base: string) => Promise<FixRisk | null>;
    now: number;
  },
): Promise<RiskFix | null> {
  const fix = await input.fixRisk(input.approved.headCommit, input.base);
  if (fix === null) {
    await store.run((q) => deleteRiskFixSteps(q, input.itemId, input.head));
    return null;
  }
  const row: RiskFix = {
    itemId: input.itemId,
    head: input.head,
    approvedHead: input.approved.headCommit,
    approvedQuestionId: input.approved.questionId,
    changed: [...fix.changed].sort(),
    paths: [...fix.paths].sort(),
    recordedAt: input.now,
  };
  await store.run((q) => saveRiskFixSteps(q, row));
  return row;
}

function listedPaths(paths: string[]): string {
  return riskLine({ tier: "high", paths }).replace(/^Risk: high — /, "");
}

export function* riskApprovalsSteps(q: Q, itemId: string): Steps<LinkAsk[]> {
  return (yield* listLinkAsksSteps(q, itemId)).filter(isRiskApproval);
}

function isRiskApproval(ask: LinkAsk): boolean {
  return ask.kind === "risk" && ask.decision === "approve" && ask.decidedBy !== null;
}

async function openRiskAsk(store: Db, itemId: string): Promise<LinkAsk | null> {
  const asks = await store.run((q) => openLinkAsksSteps(q, itemId));
  return asks.find((ask) => ask.kind === "risk") ?? null;
}

export function riskAskDetail(risk: CandidateRisk | null, fix: RiskFix | null = null): string {
  if (fix !== null && fix.paths.length > 0)
    return `High-risk paths the fix changed since the approved ${shortCommit(fix.approvedHead)}: ${listedPaths(fix.paths)}.`;
  const line = riskLine(risk);
  if (risk === null) return `${line}. Approve only after you checked what it changes.`;
  const choice = risk.matches?.find((match) => match.lists.includes("rule-files"));
  return [
    `High-risk paths changed: ${line.replace(/^Risk: high — /, "")}.`,
    ...(choice ? [`${choice.path} ${RULE_FILE_CHOICE_CHANGED}.`] : []),
  ].join("\n\n");
}

/* Security: The ask for work an external agent added through MCP or a plugin added, or for work Paws made from it. The client name is the connection's own untrusted text: one line, without the quotes it is shown in, and never longer than 80 characters. */
export function outsideRiskAskDetail(origin: OutsideOrigin, itemId: string, head: string): string {
  const ask = `A person has to approve commit ${shortCommit(head)} before it merges.`;
  if (origin !== "unknown" && "plugin" in origin)
    return origin.itemId === itemId
      ? `This work was added by the plugin “${origin.plugin}”. ${ask}`
      : `This work comes from work that the plugin “${origin.plugin}” added. ${ask}`;
  const name = (origin === "unknown" ? "" : (origin.clientName ?? ""))
    .replace(/[\p{Cc}\p{Cf}\u201c\u201d]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80)
    .trim();
  const through = name === "" ? "" : ` through “${name}”`;
  const why =
    origin === "unknown"
      ? "Paws can't tell where this work comes from."
      : origin.itemId === itemId
        ? `This work was added by an external agent${through}.`
        : `This work comes from work that an external agent added${through}.`;
  return `${why} ${ask}`;
}

export function outsideWorkReason(origin: OutsideOrigin, itemId: string): string {
  if (origin === "unknown") return "Paws can't tell where this work comes from";
  const who = "plugin" in origin ? `the plugin ${origin.plugin}` : "an external agent";
  return origin.itemId === itemId
    ? `${who} added this work`
    : `this work comes from work ${who} added`;
}

/* Security: Who may decide the ask for outside work: a workspace admin, or the member who started this item. Starting the work it comes from is not enough. */
export function* mayDecideMcpRiskSteps(
  q: Q,
  itemId: string,
  actor: { workspaceId: string; userId: string },
): Steps<boolean> {
  const { workspaceId } = actor;
  const scope = yield* itemOwnerScopeRowSteps(q, itemId);
  const own = scope?.workspaceId
    ? scope.workspaceId === workspaceId
    : yield* pawsWorkInWorkspaceSteps(q, itemId, workspaceId);
  if (!scope || !own) return false;
  const member = yield* workspaceMemberSteps(q, workspaceId, actor.userId);
  if (!workspaceMemberUsable(member)) return false;
  if (isWorkspaceAdmin(member.role)) return true;
  const start = yield* workStartSteps(q, itemId);
  return start?.startedBy != null && start.startedBy === actor.userId;
}

export async function askRiskApproval(
  store: Db,
  input: {
    item: WorkItemRecord;
    head: string;
    publicUrl: string | null;
    now: number;
    configError?: (base: string) => Promise<string | undefined>;
  },
): Promise<"asked" | "unavailable"> {
  const item = await store.run((q) => getWorkItemSteps(q, input.item.id));
  if (item === null || item.cancelRequested || item.state !== "merge_queue") return "unavailable";
  const outside = await store.run((q) => outsideOriginSteps(q, item.id));
  if (outside === null && !riskGateOn(input.publicUrl)) return "unavailable";
  await closeLinkAsksOnHead(store, item.id, input.head, input.now);
  if ((await openRiskAsk(store, item.id)) !== null) return "asked";
  const risk = await store.run((q) => getCandidateRiskSteps(q, item.id, input.head));
  const fix = await store.run((q) => getRiskFixSteps(q, item.id, input.head));
  const broken = risk ? await input.configError?.(risk.base) : undefined;
  const why = broken
    ? `${riskAskDetail(risk, fix)}\n\nThis file doesn't parse: ${broken}`
    : riskAskDetail(risk, fix);
  await store.transaction(function* (q) {
    const { question } = yield* askWithLinkSteps(q, {
      item,
      runId: item.currentRunId,
      kind: "risk",
      head: input.head,
      detail: outside
        ? [
            outsideRiskAskDetail(outside, item.id, input.head),
            ...(risk?.tier === "normal" ? [] : [why]),
          ].join("\n\n")
        : why,
      publicUrl: input.publicUrl,
      ...(outside
        ? {
            title: `Commit ${shortCommit(input.head)} needs a person's approval before it merges.`,
            linkOptional: true,
          }
        : {}),
      now: input.now,
    });
    if (question.status === "open")
      yield* recordWaitSteps(
        q,
        { itemId: item.id, reason: "head_approval", questionId: question.id, lookAt: null },
        question.createdAt,
      );
  });
  emitJobReady(store);
  return "asked";
}

export function* reverifyRiskSteps(
  q: Q,
  linkAsk: LinkAsk,
  item: WorkItemRecord,
  now: number,
  movedHead?: string,
): Steps<{ applied: boolean; jobReady: boolean }> {
  if (item.state !== "awaiting_input") return { applied: false, jobReady: false };
  yield* applyWorkItemEventSteps(q, item.id, "reverify_requested", { now });
  if (item.checkpoint)
    yield* saveCheckpointSteps(q, item.id, {
      ...item.checkpoint,
      phase: "verifying",
      wipCommit: movedHead ?? linkAsk.headCommit,
    });
  const job = yield* enqueueJobOnceSteps(q, {
    queue: JOB_KIND.reverify,
    jobKey: movedHead ? `risk-moved:${linkAsk.questionId}` : `risk-approved:${linkAsk.questionId}`,
    payload: movedHead
      ? { itemId: item.id, runId: item.currentRunId, recheckHead: true, failClosed: true }
      : { itemId: item.id, decide: true },
    now,
  });
  return { applied: true, jobReady: job.inserted };
}

export function* stopForRiskSteps(
  q: Q,
  linkAsk: LinkAsk,
  item: WorkItemRecord,
  by: string,
  now: number,
  self: string | undefined,
  notifications: { ready: boolean },
): Steps<boolean> {
  return (yield* applyWorkCommandSteps(
    q,
    { type: "stop", source: "dashboard", itemId: item.id, requestedAt: now },
    now,
    `${by} stopped this in Paws instead of approving the high-risk changes in ${shortCommit(linkAsk.headCommit)}. The pull request stays open.`,
    { keepPullRequest: true },
    self,
    notifications,
  )).applied;
}

export function riskDecidedNote(
  linkAsk: LinkAsk,
  decision: "approve" | "changes",
  by: string,
  note: string | null,
): string {
  const commit = shortCommit(linkAsk.headCommit);
  const what =
    decision === "approve"
      ? `${by} approved the high-risk changes in ${commit} in Paws. The pull request joins the merge queue.`
      : `${by} requested changes to ${commit} in Paws. The agent picks them up.`;
  return note ? `${what}\n\n${note}` : what;
}

type RiskActivity = {
  sessionId: string;
  item: WorkItemRecord;
  kind: "response" | "thought";
  body: string;
  key: string;
  now: number;
};

export function* postRiskActivitySteps(q: Q, input: RiskActivity): Steps<void> {
  yield* enqueueOutboxOnceSteps(q, {
    target: "linear",
    op: "activity",
    orderingKey: input.sessionId,
    idempotencyKey: `risk-approval:${input.key}`,
    delivery: "critical",
    payload: {
      id: randomUUID(),
      sessionId: input.sessionId,
      itemId: input.item.id,
      issueId: null,
      kind: input.kind,
      body: input.body,
    },
    now: input.now,
  });
}

import { automaticRiskApprovalSteps } from "./automatic-risk-approval";
import { randomUUID } from "node:crypto";
import { JOB_KIND, riskLine } from "../core";
import {
  applyLinearCommandSteps,
  applyWorkItemEventSteps,
  deleteRiskFixSteps,
  emitJobReady,
  enqueueJobOnceSteps,
  enqueueOutboxOnceSteps,
  getCandidateRiskSteps,
  getRiskFixSteps,
  getWorkItemSteps,
  listLinkAsksSteps,
  mcpWorkOriginSteps,
  openLinkAsksSteps,
  saveCheckpointSteps,
  saveRiskFixSteps,
  workspaceMemberSteps,
  workspaceMemberUsable,
  workStartSteps,
  type CandidateRisk,
  type Db,
  type LinkAsk,
  type McpWorkOrigin,
  type Q,
  type RiskFix,
  type Steps,
  type WorkItemRecord,
} from "../db";
import { journalCaught } from "../journal";
import type { RiskApproval } from "../merge";
import { LINK_ASK_REPLY, shortCommit } from "../questions";
import { isWorkspaceAdmin } from "../workspace";
import { askWithLinkSteps, closeLinkAsksOnHead, linkAskAvailable } from "./link-ask";
import { questionSession } from "./item-reads";

/** Why Workspace › Merging shows the risk gate as off on a Paws without an https dashboard link. */
export const RISK_GATE_NEEDS_PUBLIC_URL =
  "The risk gate is off: a high-risk pull request is approved on the issue page in Paws, so it needs a dashboard link a person can open. Set PAWS_PUBLIC_URL to an https address. Until then high-risk pull requests merge like any other.";

/** What Paws posts when a Linear reply on the risk approval became a change request. */
export const RISK_REPLY_NOTE = LINK_ASK_REPLY;

/** Why a Linear reply from someone else does not request changes on the risk approval. */
export const RISK_ANSWERERS =
  "Only the person who delegated this issue or the Linear project's lead can answer this risk approval. The task keeps waiting.";

/** Whether the risk gate is on: only a Paws with an https dashboard link can ask for the approval. */
export function riskGateOn(publicUrl: string | null | undefined): boolean {
  return linkAskAvailable(publicUrl);
}

/** The files a fix changed since `approved`, and which of them a high-risk glob matched. */
export type FixRisk = { changed: string[]; paths: string[] };

/**
 * Whether head S may merge as far as its risk goes. A normal-tier head, or any head on a Paws
 * whose risk gate is off, needs nothing. A high-risk or unclassified head needs a person's
 * approval of S in Paws, or of an earlier head with the same patch against main (`samePatch`),
 * as after a rebase. With automatic approval enabled, clean stored reviews of this exact head
 * and policy can also satisfy the gate. That evidence never carries over to another head.
 * A Linear reply never approves, so only `approve` decisions count for manual approvals.
 *
 * Work an external agent added through MCP has no such shortcuts: whatever its tier and whether
 * or not the gate is on, S merges only once a person approved S itself. No automatic approval,
 * same patch or fix carries over to it.
 *
 * A fix Paws made after the latest approval (CI, a review, a comment) keeps that approval when
 * none of the files the fix itself changed since the approved head is a high-risk path. A fix
 * is commits on top of the approved patch; a rebase that changed the patch is not one and asks. The
 * comparison is recorded for S either way: it names the approved head and why the approval
 * carried over, or the high-risk paths the next ask lists.
 */
export async function riskApprovalFor(
  store: Db,
  input: {
    itemId: string;
    head: string;
    publicUrl: string | null | undefined;
    /** Whether `approved` carries the same patch as S against `base`. */
    samePatch: (approved: string, base: string) => Promise<boolean>;
    /** What the fix from `approved` to S changed, against main's `base`. Null when unreadable. */
    fixRisk?: (approved: string, base: string) => Promise<FixRisk | null>;
    autoApproveHighRisk?: boolean;
    /** Reports the human approval the lane actually matched, for display only. */
    onHumanApproval?: (head: string, kind: "exact" | "same_patch" | "fix") => void;
    /** Current policy digest supplied by the merge caller; unreadable means no automatic approval. */
    policyDigest?: string | null;
    policyPaths?: readonly string[] | null;
    journal?: (line: string) => void;
    now?: number;
  },
): Promise<RiskApproval> {
  const humanApproved = (head: string, kind: "exact" | "same_patch" | "fix") => {
    try {
      input.onHumanApproval?.(head, kind);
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
  if ((await store.run((q) => mcpWorkOriginSteps(q, input.itemId))) !== null) {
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
  // Recompute from stored evidence on every read. Never persist an automatic approval.
  if (input.autoApproveHighRisk === true && risk?.tier === "high") {
    try {
      if ((await store.run((q) => automaticRiskApprovalSteps(q, risk, input))).eligible)
        return "approved";
    } catch (error) {
      journalCaught(
        error,
        "risk-approval.riskApprovalFor.evidence",
        input.itemId,
        undefined,
        input.journal,
      );
    }
  }
  if (risk === null) return "missing";
  for (const ask of approvals.toReversed())
    if (await input.samePatch(ask.headCommit, risk.base)) {
      humanApproved(ask.headCommit, "same_patch");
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

/**
 * Compares S with the approved ask and records the result. It runs on every read: the high-risk
 * paths come from Settings and `.paws/high-risk-paths`, which can change before S merges, so a
 * stored comparison is never trusted. A fix Paws cannot read drops any earlier record of S.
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

/** "`a.ts`, `b.ts` and 3 more", as `riskLine` lists paths. */
function listedPaths(paths: string[]): string {
  return riskLine({ tier: "high", paths }).replace(/^Risk: high — /, "");
}

/** Risk link asks a signed-in person approved on the item page, oldest first. */
export function* riskApprovalsSteps(q: Q, itemId: string): Steps<LinkAsk[]> {
  return (yield* listLinkAsksSteps(q, itemId)).filter(isRiskApproval);
}

function isRiskApproval(ask: LinkAsk): boolean {
  return ask.kind === "risk" && ask.decision === "approve" && ask.decidedBy !== null;
}

/** The open risk ask of the item, if any. */
async function openRiskAsk(store: Db, itemId: string): Promise<LinkAsk | null> {
  const asks = await store.run((q) => openLinkAsksSteps(q, itemId));
  return asks.find((ask) => ask.kind === "risk") ?? null;
}

/**
 * "High-risk paths changed: `src/auth/session.ts`." for Linear and the Risk card. After an
 * approval only the fix's own high-risk paths since the approved head are listed.
 */
export function riskAskDetail(risk: CandidateRisk | null, fix: RiskFix | null = null): string {
  if (fix !== null && fix.paths.length > 0)
    return `High-risk paths the fix changed since the approved ${shortCommit(fix.approvedHead)}: ${listedPaths(fix.paths)}.`;
  const line = riskLine(risk);
  return risk === null
    ? `${line}. Approve only after you checked what it changes.`
    : `High-risk paths changed: ${line.replace(/^Risk: high — /, "")}.`;
}

/**
 * The ask for work an external agent added through MCP. The client name is the connection's own
 * untrusted text: one line, without the quotes it is shown in, and never longer than 80 characters.
 */
export function mcpRiskAskDetail(clientName: string | null, head: string): string {
  const name = (clientName ?? "")
    .replace(/[\p{Cc}\p{Cf}\u201c\u201d]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80)
    .trim();
  const through = name === "" ? "" : ` through “${name}”`;
  return `This work was added by an external agent${through}. A person has to approve commit ${shortCommit(head)} before it merges.`;
}

/**
 * Who may decide the risk ask of work added through MCP: the person who started the item and the
 * workspace's admins, signed in to the item's workspace. No MCP connection decides.
 */
export function* mayDecideMcpRiskSteps(
  q: Q,
  origin: McpWorkOrigin,
  actor: { workspaceId: string; userId: string },
): Steps<boolean> {
  if (actor.workspaceId !== origin.workspaceId) return false;
  const member = yield* workspaceMemberSteps(q, origin.workspaceId, actor.userId);
  if (!workspaceMemberUsable(member)) return false;
  if (isWorkspaceAdmin(member.role)) return true;
  const start = yield* workStartSteps(q, origin.itemId);
  return start?.startedBy != null && start.startedBy === actor.userId;
}

/**
 * Holds high-risk head S out of the merge queue and asks the delegator or the project lead to
 * approve it on the item page: one elicitation with a Markdown body and no options, the link on
 * the session while it is open, and one reminder after 24 hours. Asks bound to other heads close.
 */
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
  const origin = await store.run((q) => mcpWorkOriginSteps(q, item.id));
  if ((origin === null && !riskGateOn(input.publicUrl)) || questionSession(item) === null)
    return "unavailable";
  await closeLinkAsksOnHead(store, item.id, input.head, input.now);
  if ((await openRiskAsk(store, item.id)) !== null) return "asked";
  const risk = await store.run((q) => getCandidateRiskSteps(q, item.id, input.head));
  const fix = await store.run((q) => getRiskFixSteps(q, item.id, input.head));
  const broken = risk ? await input.configError?.(risk.base) : undefined;
  const why = broken
    ? `${riskAskDetail(risk, fix)}\n\nThis file doesn't parse: ${broken}`
    : riskAskDetail(risk, fix);
  await store.transaction((q) =>
    askWithLinkSteps(q, {
      item,
      runId: item.currentRunId,
      kind: "risk",
      head: input.head,
      // A normal-tier head of MCP-added work has no risk detail to add.
      detail: origin
        ? [
            mcpRiskAskDetail(origin.clientName, input.head),
            ...(risk?.tier === "normal" ? [] : [why]),
          ].join("\n\n")
        : why,
      publicUrl: input.publicUrl,
      ...(origin
        ? {
            title: `Commit ${shortCommit(input.head)} needs a person's approval before it merges.`,
            linkOptional: true,
          }
        : {}),
      now: input.now,
    }),
  );
  emitJobReady(store);
  return "asked";
}

/**
 * A person approved S on the item page: the item verifies S again from Closeout's recorded
 * results and, once accepted, joins the merge queue, where `mergeable(S)` finds the approval.
 */
export function* approveRiskSteps(
  q: Q,
  linkAsk: LinkAsk,
  item: WorkItemRecord,
  now: number,
): Steps<{ applied: boolean; jobReady: boolean }> {
  if (item.state !== "awaiting_input") return { applied: false, jobReady: false };
  yield* applyWorkItemEventSteps(q, item.id, "reverify_requested", { now });
  if (item.checkpoint)
    yield* saveCheckpointSteps(q, item.id, {
      ...item.checkpoint,
      phase: "verifying",
      wipCommit: linkAsk.headCommit,
    });
  const job = yield* enqueueJobOnceSteps(q, {
    queue: JOB_KIND.reverify,
    jobKey: `risk-approved:${linkAsk.questionId}`,
    payload: { itemId: item.id, decide: true },
    now,
  });
  return { applied: true, jobReady: job.inserted };
}

/**
 * Stop on the Risk card: the item stops and its pull request stays open. Posts the stop
 * response in Linear. Returns whether the item stopped.
 */
export function* stopForRiskSteps(
  q: Q,
  linkAsk: LinkAsk,
  item: WorkItemRecord,
  by: string,
  now: number,
  self: string | undefined,
  notifications: { ready: boolean },
): Steps<boolean> {
  return (yield* applyLinearCommandSteps(
    q,
    { type: "stop", source: "dashboard", itemId: item.id, requestedAt: now },
    now,
    `${by} stopped this in Paws instead of approving the high-risk changes in ${shortCommit(linkAsk.headCommit)}. The pull request stays open.`,
    { keepPullRequest: true },
    self,
    notifications,
  )).applied;
}

/** The line Paws posts once a person approved or requested changes on the Risk card. */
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

/**
 * The handoff for a Linear reply on the risk approval: the reply is the change request, as
 * Request changes on the Risk card, and approves nothing.
 */
export function riskReplyHandoff(linkAsk: LinkAsk, reply: string): string {
  return [
    "Handoff from the previous session.",
    `A person replied in Linear while Paws waited for the risk approval of ${shortCommit(linkAsk.headCommit)}. Treat the reply as requested changes; it approves nothing:`,
    reply.trim(),
  ].join("\n");
}

/**
 * A risk decision on the session. Posted after the pull request response, so the key carries
 * the `risk-approval:` prefix the activity gate lets through: a `response` for an approval and
 * a `thought` for a change request.
 */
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
      issueId: input.item.linearIssueId,
      kind: input.kind,
      body: input.body,
    },
    now: input.now,
  });
}

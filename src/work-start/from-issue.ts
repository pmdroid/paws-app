import { workItemSourceLabels, workItemSourceRef, type IssueRef } from "../core";
import type { Db } from "../db";
import { saveAndStartWork } from "./start";

/** The parts of issue intake's start request the start command reads. */
export type IssueStart = {
  instance: string;
  eventKey: string;
  issue: IssueRef;
  brief: {
    key: string;
    title: string;
    description: string | null;
    acceptanceCriteria?: string | null;
    team?: SourceRef | null;
    project?: SourceRef | null;
    labels?: readonly string[];
  };
  /** The open issues that block this one, and when Paws began reading them. */
  blockedBy?: readonly { externalId: string }[];
  blockersReadAt?: number;
  owner: { workspaceId: string; userId: string };
  projectLead?: { workspaceId: string; userId: string } | null;
};

type SourceRef = { id: string; name: string | null };

export type IssueStartResult = { kind: "started" } | { kind: "refused"; reason: string };

const MAX_BLOCKERS = 100;

/**
 * Start the work an issue provider's start request asks for, through the same start command as
 * the New work form and MCP. The request's key makes a repeat return the same work. The work keeps
 * the provider's issue as its source, has no repository until one is chosen and runs in code mode.
 * While an issue that blocks it is open, the started work waits.
 */
export async function startWorkFromIssue(
  store: Db,
  request: IssueStart,
  options: { now?: () => number } = {},
): Promise<IssueStartResult> {
  const { brief, projectLead } = request;
  const blockers = [...new Set((request.blockedBy ?? []).map((issue) => issue.externalId))].filter(
    (externalId) => externalId !== request.issue.externalId,
  );
  if (blockers.length > MAX_BLOCKERS)
    return { kind: "refused", reason: `More than ${MAX_BLOCKERS} open issues block this one.` };
  const result = await saveAndStartWork(store, {
    actor: request.owner,
    title: (brief.title.trim() || brief.key).slice(0, 200),
    brief: brief.description?.trim() || brief.title.trim() || brief.key,
    acceptanceCriteria: brief.acceptanceCriteria ?? null,
    repository: null,
    mode: "code",
    source: request.issue,
    sourceBlockers: {
      instance: request.instance,
      externalIds: blockers,
      readAt: request.blockersReadAt ?? 0,
    },
    sourceScope: {
      team: workItemSourceRef(brief.team),
      project: workItemSourceRef(brief.project),
      labels: workItemSourceLabels(brief.labels),
      leadUserId:
        projectLead?.workspaceId === request.owner.workspaceId ? projectLead.userId : null,
    },
    idempotencyKey: `${request.instance}:${request.eventKey}`.slice(0, 200),
    ...(options.now ? { now: options.now() } : {}),
  });
  return result.ok ? { kind: "started" } : { kind: "refused", reason: result.refusal.message };
}

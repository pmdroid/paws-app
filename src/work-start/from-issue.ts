import { workItemSourceLabels, workItemSourceRef, type BlockerHold, type IssueRef } from "../core";
import {
  openSourceIssueWorkSteps,
  saveSourceIssueScopeSteps,
  saveUnstartedWorkTextSteps,
  type Db,
  type Q,
  type SourceIssueWork,
  type Steps,
} from "../db";
import {
  saveAndStartWork,
  saveSourceBlockersSteps,
  saveSourceLeadSteps,
  startWorkSteps,
  workBrief,
} from "./start";

/** The parts of issue intake's start request the start command reads. */
export type IssueStart = {
  instance: string;
  eventKey: string;
  closingLine?: string;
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
  blockedBy?: readonly { externalId: string; hold?: BlockerHold | null }[];
  blockersReadAt?: number;
  owner: { workspaceId: string; userId: string };
  projectLead?: { workspaceId: string; userId: string } | null;
};

type SourceRef = { id: string; name: string | null };

export type IssueStartResult = { kind: "started" } | { kind: "refused"; reason: string };

const MAX_BLOCKERS = 100;

type IssueContent = Pick<IssueStart, "issue" | "brief" | "blockersReadAt" | "projectLead"> & {
  blockedBy?: IssueStart["blockedBy"] | null;
};

function issuesBlocking({
  issue,
  blockedBy,
}: {
  issue: { externalId: string };
  blockedBy?: IssueContent["blockedBy"];
}) {
  const found = new Map<string, { externalId: string; hold: BlockerHold | null }>();
  for (const { externalId, hold } of blockedBy ?? [])
    if (externalId !== issue.externalId)
      found.set(externalId, { externalId, hold: hold ?? found.get(externalId)?.hold ?? null });
  return [...found.values()];
}

function issueText(brief: IssueStart["brief"]) {
  return {
    title: (brief.title.trim() || brief.key).slice(0, 200),
    brief: brief.description?.trim() || brief.title.trim() || brief.key,
    acceptanceCriteria: brief.acceptanceCriteria ?? null,
  };
}

function sourceScope({ brief, projectLead }: IssueContent, workspaceId: string) {
  return {
    team: workItemSourceRef(brief.team),
    project: workItemSourceRef(brief.project),
    labels: workItemSourceLabels(brief.labels),
    leadUserId: projectLead?.workspaceId === workspaceId ? projectLead.userId : null,
  };
}

function* takeIssueContentSteps(
  q: Q,
  work: SourceIssueWork,
  content: IssueContent,
  instance: string,
): Steps<void> {
  const scope = sourceScope(content, work.workspaceId);
  yield* saveSourceIssueScopeSteps(q, work.itemId, scope);
  yield* saveSourceLeadSteps(q, work.workspaceId, work.itemId, scope);
  const text = issueText(content.brief);
  yield* saveUnstartedWorkTextSteps(q, work.itemId, {
    title: text.title,
    brief: { ...work.brief, ...workBrief(work.itemId, { ...text, source: content.issue }) },
  });
  if (content.blockedBy)
    yield* saveSourceBlockersSteps(q, work.itemId, {
      issues: issuesBlocking(content),
      readAt: content.blockersReadAt ?? 0,
      provider: content.issue.provider,
      instance,
    });
}

/**
 * Start the follow-up Paws already keeps for this issue. Null when it keeps none: the issue then
 * gets new work.
 */
async function startKeptFollowUp(
  store: Db,
  request: IssueStart,
  now: number | undefined,
): Promise<IssueStartResult | null> {
  const target = { instance: request.instance, externalId: request.issue.externalId };
  return store.transaction(function* (q): Steps<IssueStartResult | null> {
    for (const work of yield* openSourceIssueWorkSteps(q, target)) {
      if (work.state !== "proposed" || work.workspaceId !== request.owner.workspaceId) continue;
      yield* takeIssueContentSteps(q, work, request, request.instance);
      const started = yield* startWorkSteps(q, {
        actor: request.owner,
        itemId: work.itemId,
        ...(now === undefined ? {} : { now }),
      });
      return started.ok
        ? { kind: "started" }
        : { kind: "refused", reason: started.refusal.message };
    }
    return null;
  });
}

/**
 * Bring the open work of a changed issue up to date with its source: its team, project, labels,
 * lead and blockers. Work no agent has run on also takes the new title and description. Paws reads
 * the issue only when it has such work.
 */
export async function refreshWorkFromIssue(
  store: Db,
  changed: {
    instance: string;
    issue: IssueRef;
    read: () => Promise<IssueContent | null>;
  },
): Promise<void> {
  const target = { instance: changed.instance, externalId: changed.issue.externalId };
  if ((await store.run((q) => openSourceIssueWorkSteps(q, target))).length === 0) return;
  const content = await changed.read();
  if (content === null) return;
  await store.transaction(function* (q) {
    for (const work of yield* openSourceIssueWorkSteps(q, target))
      yield* takeIssueContentSteps(q, work, content, changed.instance);
  });
}

/** Replace the stored blockers of an issue's open work with the ones its source names now. */
export async function refreshWorkBlockers(
  store: Db,
  input: {
    instance: string;
    issue: { provider: string; externalId: string };
    blockedBy: NonNullable<IssueContent["blockedBy"]>;
    blockersReadAt: number;
  },
): Promise<void> {
  const { instance, issue } = input;
  await store.transaction(function* (q) {
    const target = { instance, externalId: issue.externalId };
    for (const work of yield* openSourceIssueWorkSteps(q, target))
      yield* saveSourceBlockersSteps(q, work.itemId, {
        issues: issuesBlocking(input),
        readAt: input.blockersReadAt,
        provider: issue.provider,
        instance,
      });
  });
}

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
  const { brief } = request;
  const blockers = issuesBlocking(request);
  if (blockers.length > MAX_BLOCKERS)
    return { kind: "refused", reason: `More than ${MAX_BLOCKERS} open issues block this one.` };
  const kept = await startKeptFollowUp(store, request, options.now?.());
  if (kept) return kept;
  const result = await saveAndStartWork(store, {
    actor: request.owner,
    ...issueText(brief),
    repository: null,
    mode: "code",
    source: request.issue,
    ...(request.closingLine ? { closingLine: request.closingLine } : {}),
    sourceInstance: request.instance,
    sourceBlockers: { issues: blockers, readAt: request.blockersReadAt ?? 0 },
    sourceScope: sourceScope(request, request.owner.workspaceId),
    idempotencyKey: `${request.instance}:${request.eventKey}`.slice(0, 200),
    ...(options.now ? { now: options.now() } : {}),
  });
  return result.ok ? { kind: "started" } : { kind: "refused", reason: result.refusal.message };
}

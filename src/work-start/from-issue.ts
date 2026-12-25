import { workItemSourceLabels, workItemSourceRef, type BlockerHold, type IssueRef } from "../core";
import {
  openSourceIssueWorkSteps,
  issueSourceInstallSteps,
  setWorkGroupParentSteps,
  workItemParentSteps,
  listWorkGroupChildrenSteps,
  saveItemDependenciesSteps,
  listItemBlockerNodesSteps,
  lockWorkRelationsSteps,
  ITEM_DEPENDENCY,
  saveSourceIssueScopeSteps,
  saveUnstartedWorkTextSteps,
  type Db,
  type Q,
  type SourceIssueWork,
  type Steps,
} from "../db";
import {
  retryRacedWrite,
  saveAndStartWorkSteps,
  type SaveWorkInput,
  saveSourceBlockersSteps,
  saveSourceLeadSteps,
  startWorkSteps,
  workBrief,
} from "./start";

export type IssueStart = {
  children?: readonly (IssueContent & { closingLine: string })[];
  instance: string;
  eventKey: string;
  closingLine?: string;
  issue: IssueRef;
  repository?: string;
  brief: {
    key: string;
    title: string;
    description: string | null;
    acceptanceCriteria?: string | null;
    team?: SourceRef | null;
    project?: SourceRef | null;
    labels?: readonly string[];
  };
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

class GroupRefusal extends Error {}

function* startOne(q: Q, request: IssueStart, grouped: boolean, now: number): Steps<string> {
  const { brief } = request;
  const blockers = issuesBlocking(request);
  if (blockers.length > MAX_BLOCKERS)
    throw new GroupRefusal(`More than ${MAX_BLOCKERS} open issues block this one.`);
  const target = { instance: request.instance, externalId: request.issue.externalId };
  for (const work of yield* openSourceIssueWorkSteps(q, target)) {
    if (work.workspaceId !== request.owner.workspaceId) continue;
    if (work.state === "proposed") {
      yield* takeIssueContentSteps(q, work, request, request.instance);
      const started = yield* startWorkSteps(q, { actor: request.owner, itemId: work.itemId, now });
      if (!started.ok) throw new GroupRefusal(started.refusal.message);
      return work.itemId;
    }
    if (
      grouped ||
      (yield* workItemParentSteps(q, work.itemId)) ||
      (yield* listWorkGroupChildrenSteps(q, work.itemId)).length
    )
      return work.itemId;
  }
  const input: SaveWorkInput = {
    actor: request.owner,
    ...issueText(brief),
    repository: request.repository ?? null,
    mode: "code",
    source: request.issue,
    ...(request.closingLine ? { closingLine: request.closingLine } : {}),
    sourceInstance: request.instance,
    sourceBlockers: { issues: blockers, readAt: request.blockersReadAt ?? 0 },
    sourceScope: sourceScope(request, request.owner.workspaceId),
    idempotencyKey: `${request.instance}:${request.eventKey}`.slice(0, 200),
    now,
  };
  const result = yield* saveAndStartWorkSteps(q, input);
  if (!result.ok) throw new GroupRefusal(result.refusal.message);
  return result.item.id;
}

export async function startWorkFromIssue(
  store: Db,
  request: IssueStart,
  options: { now?: () => number } = {},
): Promise<IssueStartResult> {
  const now = (options.now ?? Date.now)();
  const children = request.children ?? [];
  try {
    await retryRacedWrite(store, function* (q) {
      yield* lockWorkRelationsSteps(q, request.owner.workspaceId);
      const install = yield* issueSourceInstallSteps(
        q,
        request.owner.workspaceId,
        request.issue.provider,
      );
      if (install && (install.instance !== request.instance || install.state !== "connected"))
        throw new GroupRefusal("The issue source changed before the work started.");
      const parent = yield* startOne(q, request, children.length > 0, now);
      if (!children.length || (yield* listWorkGroupChildrenSteps(q, parent)).length) return;
      const dependencies = yield* listItemBlockerNodesSteps(q, { id: parent });
      for (const [index, child] of children.entries()) {
        const id = yield* startOne(
          q,
          {
            ...child,
            owner: request.owner,
            blockedBy: child.blockedBy ?? [],
            instance: request.instance,
            eventKey: "child:" + parent + ":" + index,
          },
          true,
          now,
        );
        if (yield* workItemParentSteps(q, id))
          throw new GroupRefusal("A sub-issue already belongs to another group.");
        yield* setWorkGroupParentSteps(q, id, parent, index);
        dependencies.push({ kind: ITEM_DEPENDENCY, ref: id });
      }
      yield* saveItemDependenciesSteps(q, parent, dependencies);
    });
    return { kind: "started" };
  } catch (error) {
    if (error instanceof GroupRefusal) return { kind: "refused", reason: error.message };
    throw error;
  }
}

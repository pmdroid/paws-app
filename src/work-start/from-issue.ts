import { projectTargetSteps } from "./project-routes";
import { workItemSourceLabels, workItemSourceRef, type BlockerHold, type IssueRef } from "../core";
import {
  openSourceIssueWorkSteps,
  workStartSteps,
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
  startedFreshSteps,
  trackerLabel,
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
  /* Why: A fresh start in Paws has a key of its own, not one of the source's events. */
  freshStartKey?: string;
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

export type IssueStartContent = Omit<IssueStart, "eventKey" | "freshStartKey" | "owner">;

/* Why: The issue of finished work, read again from its source, or why the source wouldn't start work on it. */
export type FreshIssue =
  | { kind: "ready"; content: IssueStartContent }
  | { kind: "not_connected" }
  | { kind: "not_accepted" }
  | { kind: "refused"; reason: string };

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

const FOLLOW_UP = "\n\nFollow-up instructions:\n";

/* Why: What a person asked for when they started finished work again goes after the text of the first round. */
export const withFollowUp = (text: string, message: string) => `${text}${FOLLOW_UP}${message}`;

/* Why: A change to the issue brings its new text, but not what the person asked for in Paws. */
function keptFollowUp(saved: string | null | undefined, text: string): string {
  const at = saved?.lastIndexOf(FOLLOW_UP) ?? -1;
  return at === -1 ? text : text + saved!.slice(at);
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
  const freshStart = yield* startedFreshSteps(q, work.itemId);
  yield* saveUnstartedWorkTextSteps(q, work.itemId, {
    title: text.title,
    brief: {
      ...work.brief,
      ...workBrief(work.itemId, {
        ...text,
        brief: freshStart ? keptFollowUp(work.brief?.issue.description, text.brief) : text.brief,
        source: content.issue,
        sourceName: trackerLabel(q, { issue: content.issue, brief: work.brief }),
      }),
    },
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

/* Invariant: Thrown, so that nothing of a refused start is saved. */
export class IssueStartRefused extends Error {}

function* startOne(q: Q, request: IssueStart, grouped: boolean, now: number): Steps<string> {
  const { brief } = request;
  let repository = request.repository;
  const { workspaceId } = request.owner;
  if (!repository && brief.project) {
    const install = yield* issueSourceInstallSteps(q, workspaceId, request.issue.provider, true);
    if (install) {
      if (
        install.state !== "connected" ||
        install.revokedAt !== null ||
        install.instance !== request.instance
      )
        throw new IssueStartRefused("The tracker installation changed.");
      const target = yield* projectTargetSteps(
        q,
        request.owner,
        install,
        brief.project.id,
        brief.team?.id,
      );
      if (target.problem) throw new IssueStartRefused(target.problem);
      repository = target.repository;
    }
  }
  const blockers = issuesBlocking(request);
  if (blockers.length > MAX_BLOCKERS)
    throw new IssueStartRefused(`More than ${MAX_BLOCKERS} open issues block this one.`);
  const target = { instance: request.instance, externalId: request.issue.externalId };
  for (const work of yield* openSourceIssueWorkSteps(q, target)) {
    if (work.workspaceId !== request.owner.workspaceId) continue;
    if (work.state === "proposed") {
      if (repository && (yield* workStartSteps(q, work.itemId))?.repository !== repository)
        throw new IssueStartRefused(
          "The proposed work uses a different target. Review it before starting.",
        );
      yield* takeIssueContentSteps(q, work, request, request.instance);
      const started = yield* startWorkSteps(q, { actor: request.owner, itemId: work.itemId, now });
      if (!started.ok) throw new IssueStartRefused(started.refusal.message);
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
    repository: repository ?? null,
    source: request.issue,
    ...(request.closingLine ? { closingLine: request.closingLine } : {}),
    sourceInstance: request.instance,
    sourceBlockers: { issues: blockers, readAt: request.blockersReadAt ?? 0 },
    sourceScope: sourceScope(request, request.owner.workspaceId),
    idempotencyKey:
      request.freshStartKey ?? `${request.instance}:${request.eventKey}`.slice(0, 200),
    now,
  };
  const result = yield* saveAndStartWorkSteps(q, input);
  if (!result.ok) throw new IssueStartRefused(result.refusal.message);
  return result.item.id;
}

/* Invariant: Starts the issue and its open sub-issues, or throws IssueStartRefused. Returns the work of the issue itself. */
export function* startIssueWorkSteps(q: Q, request: IssueStart, now: number): Steps<string> {
  const children = request.children ?? [];
  yield* lockWorkRelationsSteps(q, request.owner.workspaceId);
  const install = yield* issueSourceInstallSteps(
    q,
    request.owner.workspaceId,
    request.issue.provider,
  );
  if (install && (install.instance !== request.instance || install.state !== "connected"))
    throw new IssueStartRefused("The issue source changed before the work started.");
  const parent = yield* startOne(q, request, children.length > 0, now);
  if (!children.length || (yield* listWorkGroupChildrenSteps(q, parent)).length) return parent;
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
      throw new IssueStartRefused("A sub-issue already belongs to another group.");
    yield* setWorkGroupParentSteps(q, id, parent, index);
    dependencies.push({ kind: ITEM_DEPENDENCY, ref: id });
  }
  yield* saveItemDependenciesSteps(q, parent, dependencies);
  return parent;
}

export async function startWorkFromIssue(
  store: Db,
  request: IssueStart,
  options: { now?: () => number } = {},
): Promise<IssueStartResult> {
  const now = (options.now ?? Date.now)();
  try {
    await retryRacedWrite(store, (q) => startIssueWorkSteps(q, request, now));
    return { kind: "started" };
  } catch (error) {
    if (error instanceof IssueStartRefused) return { kind: "refused", reason: error.message };
    throw error;
  }
}

import { createHash } from "node:crypto";
import { projectTargetSteps } from "./project-routes";
import {
  isAt,
  storable,
  workItemSourceLabels,
  workItemSourceRef,
  type BlockerHold,
  type IssueRef,
  type WorkBrief,
} from "../core";
import {
  getWorkItemSteps,
  keepIssueTextSteps,
  openSourceIssueWorkSteps,
  workStartSteps,
  issueSourceInstallSteps,
  setWorkGroupParentSteps,
  workIssueSteps,
  workItemParentSteps,
  linkProposedWorkSteps,
  listWorkGroupChildrenSteps,
  madeIssueWorkSteps,
  saveItemDependenciesSteps,
  listItemBlockerNodesSteps,
  lockWorkRelationsSteps,
  ITEM_DEPENDENCY,
  saveSourceIssueScopeSteps,
  saveUnstartedWorkTextSteps,
  startedFreshSteps,
  trackerLabel,
  emitJobReady,
  type Db,
  type Q,
  type SourceIssueWork,
  type Steps,
} from "../db";
import { issueChangedSteps, leaveFlowSteps } from "../issue-flows";
import {
  actorRefusalSteps,
  childRefusal,
  retryRacedWrite,
  saveWorkSteps,
  type SaveWorkInput,
  type StartActor,
  type StartRefusal,
  saveSourceBlockersSteps,
  saveSourceLeadSteps,
  startAgainSteps,
  startWorkSteps,
  workBrief,
} from "./start";
import type { StartWait } from "./waits";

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
  blockedBy?: readonly { externalId: string; key?: string; hold?: BlockerHold | null }[];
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

export type IssueStartResult =
  | { kind: "started" }
  /* Invariant: The work waits for a yes in Paws, and `url` is where to give it. */
  | { kind: "waits"; url: string | null }
  /* Invariant: `url` is there when the issue itself has to say the reason. */
  | { kind: "refused"; reason: string; url?: string | null };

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
  const found = new Map<string, { externalId: string; key?: string; hold: BlockerHold | null }>();
  for (const { externalId, key = found.get(externalId)?.key, hold } of blockedBy ?? [])
    if (externalId !== issue.externalId)
      found.set(externalId, {
        externalId,
        ...(key ? { key } : {}),
        hold: hold ?? found.get(externalId)?.hold ?? null,
      });
  return [...found.values()];
}

function issueText(brief: IssueStart["brief"]) {
  return {
    title: storable(brief.title.trim() || brief.key, 200),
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

const hashOf = (text: ReturnType<typeof issueText>) =>
  createHash("sha256")
    .update(JSON.stringify([text.title, text.brief, text.acceptanceCriteria]))
    .digest("hex");

/* Invariant: The tracker's copy of a text that was written in Paws is not a change. Once somebody changes it there, its text counts. */
function* changedTextSteps(
  q: Q,
  itemId: string,
  text: ReturnType<typeof issueText>,
): Steps<boolean> {
  const made = yield* workIssueSteps(q, itemId);
  if (made === null) return true;
  const textHash = hashOf(text);
  if (made.textHash === textHash) return false;
  yield* keepIssueTextSteps(q, itemId, textHash);
  return true;
}

function* takeIssueContentSteps(
  q: Q,
  work: SourceIssueWork,
  content: IssueContent,
  instance: string,
  now: number,
): Steps<void> {
  const scope = sourceScope(content, work.workspaceId);
  yield* saveSourceIssueScopeSteps(q, work.itemId, scope);
  yield* saveSourceLeadSteps(q, work.workspaceId, work.itemId, scope);
  const text = issueText(content.brief);
  if (yield* changedTextSteps(q, work.itemId, text)) {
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
  }
  if (content.blockedBy)
    yield* saveSourceBlockersSteps(q, work.itemId, {
      issues: issuesBlocking(content),
      readAt: content.blockersReadAt ?? 0,
      provider: content.issue.provider,
      instance,
    });
  yield* issueChangedSteps(q, work.itemId, now);
}

export async function refreshWorkFromIssue(
  store: Db,
  changed: {
    instance: string;
    issue: IssueRef;
    read: () => Promise<IssueContent | null>;
  },
  now: () => number = Date.now,
): Promise<void> {
  const target = { instance: changed.instance, externalId: changed.issue.externalId };
  if ((await store.run((q) => openSourceIssueWorkSteps(q, target))).length === 0) return;
  const content = await changed.read();
  if (content === null) return;
  await store.transaction(function* (q) {
    for (const work of yield* openSourceIssueWorkSteps(q, target))
      yield* takeIssueContentSteps(q, work, content, changed.instance, now());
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

/* Invariant: Gives unstarted work the issue that Paws made for it. The title and the text of the work stay. Null when it has it, and otherwise why it can't. */
export function* linkNewIssueSteps(
  q: Q,
  work: { itemId: string; workspaceId: string; brief: WorkBrief | null },
  content: IssueStartContent,
): Steps<string | null> {
  const { issue, instance, closingLine } = content;
  const { itemId, workspaceId } = work;
  const others = yield* openSourceIssueWorkSteps(q, { instance, externalId: issue.externalId });
  if (others.length) return `Other work in Paws already has the issue ${issue.key}.`;
  const scope = sourceScope(content, workspaceId);
  const own = work.brief?.issue;
  const linked = yield* linkProposedWorkSteps(q, itemId, {
    ...{ issue, instance, scope },
    brief: {
      ...work.brief,
      ...workBrief(itemId, {
        title: own?.title ?? content.brief.title,
        brief: own?.description ?? "",
        acceptanceCriteria: own?.acceptanceCriteria ?? null,
        source: issue,
        sourceName: trackerLabel(q, { issue }),
        ...(closingLine ? { closingLine } : {}),
      }),
    },
  });
  if (!linked) return "This work is not waiting to start.";
  yield* keepIssueTextSteps(q, itemId, hashOf(issueText(content.brief)));
  yield* saveSourceLeadSteps(q, workspaceId, itemId, scope);
  return null;
}

/* Invariant: Thrown, so that nothing of a refused start is saved. */
export class IssueStartRefused extends Error {
  constructor(
    message: string,
    readonly flow = false,
  ) {
    super(message);
  }
}

/* Invariant: Finds the open work of this issue or saves it. `ready` says that it has not started yet. */
function* saveOne(
  q: Q,
  request: IssueStart,
  now: number,
): Steps<{ itemId: string; ready: boolean }> {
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
    if (isAt(work, "start")) {
      if (repository && (yield* workStartSteps(q, work.itemId))?.repository !== repository)
        throw new IssueStartRefused(
          "The proposed work uses a different target. Review it before starting.",
        );
      yield* takeIssueContentSteps(q, work, request, request.instance, now);
      return { itemId: work.itemId, ready: true };
    }
    return { itemId: work.itemId, ready: false };
  }
  const made = yield* madeIssueWorkSteps(q, workspaceId, { ...target, title: brief.title });
  if (made && !made.lost) return { itemId: made.itemId, ready: false };
  // Why: Paws may be saving the address of this very issue right now. The event comes again.
  if (made && (made.lockedUntil ?? 0) > now) throw new Error("Paws is creating this issue.");
  if (made)
    throw new IssueStartRefused(
      "This may be the issue that Paws made for work that waits for one. Open that work in Paws and name this issue there.",
    );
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
  const saved = yield* saveWorkSteps(q, input);
  if (!saved.ok) throw new IssueStartRefused(saved.refusal.message);
  return { itemId: saved.item.id, ready: saved.start.startedAt === null };
}

/* Invariant: Gives what the work waits for, or null when it has started. */
function* startOne(
  q: Q,
  actor: StartActor,
  itemId: string,
  now: number,
  named = (refusal: StartRefusal) => refusal,
): Steps<StartWait | null> {
  const run = yield* startAgainSteps(q, actor, itemId, now);
  if (run !== null) return { run };
  const started = yield* startWorkSteps(q, { actor, itemId, now });
  if (!started.ok)
    throw new IssueStartRefused(named(started.refusal).message, started.refusal.reason === "flow");
  return started.waits ?? null;
}

/* Invariant: Starts the issue and its open sub-issues, each with a flow of its own, or throws IssueStartRefused. Gives the work of
 * the issue itself and what that one waits for. Its sub-issues wait with it, and start together with it. */
export function* startIssueWorkSteps(
  q: Q,
  request: IssueStart,
  now: number,
): Steps<{ itemId: string; waits: StartWait | null }> {
  const { owner, children = [] } = request;
  yield* lockWorkRelationsSteps(q, owner.workspaceId);
  const install = yield* issueSourceInstallSteps(q, owner.workspaceId, request.issue.provider);
  if (install && (install.instance !== request.instance || install.state !== "connected"))
    throw new IssueStartRefused("The issue source changed before the work started.");
  // Security: The work may be there already, so no start would ask who hands the issue over.
  const refusal = yield* actorRefusalSteps(q, owner);
  if (refusal) throw new IssueStartRefused(refusal.message);
  const { itemId, ready } = yield* saveOne(q, request, now);
  const added = children.length ? yield* saveChildrenSteps(q, request, itemId, children, now) : [];
  if (ready) return { itemId, waits: yield* startOne(q, owner, itemId, now) };
  for (const id of added) {
    const child = (yield* getWorkItemSteps(q, id))!;
    yield* startOne(q, owner, id, now, (reason) => childRefusal(child, reason));
  }
  return { itemId, waits: null };
}

/* Invariant: Leaves the sub-issues alone that the parent already has. Gives the new ones that have not started yet. */
function* saveChildrenSteps(
  q: Q,
  { owner, instance }: IssueStart,
  parent: string,
  children: NonNullable<IssueStart["children"]>,
  now: number,
): Steps<string[]> {
  const dependencies = yield* listItemBlockerNodesSteps(q, { id: parent });
  const open: string[] = [];
  const group = yield* listWorkGroupChildrenSteps(q, parent);
  const has = new Set<string | undefined>();
  for (const { id } of group) has.add((yield* getWorkItemSteps(q, id))?.issue?.externalId);
  const added = children.filter(({ issue }) => !has.has(issue.externalId));
  for (const [index, child] of added.entries()) {
    const { itemId, ready } = yield* saveOne(
      q,
      {
        ...child,
        owner,
        blockedBy: child.blockedBy ?? [],
        instance,
        eventKey: "child:" + parent + ":" + child.issue.externalId,
      },
      now,
    );
    if (yield* workItemParentSteps(q, itemId))
      throw new IssueStartRefused("A sub-issue already belongs to another group.");
    yield* setWorkGroupParentSteps(q, itemId, parent, group.length + index);
    yield* leaveFlowSteps(q, itemId, now);
    dependencies.push({ kind: ITEM_DEPENDENCY, ref: itemId });
    if (ready) open.push(itemId);
  }
  yield* saveItemDependenciesSteps(q, parent, dependencies);
  return open;
}

export async function startWorkFromIssue(
  store: Db,
  request: IssueStart,
  options: {
    now?: () => number;
    workUrl?: (key: string) => string | null;
    flowsUrl?: () => string | null;
  } = {},
): Promise<IssueStartResult> {
  const now = (options.now ?? Date.now)();
  try {
    const { key, waits } = await retryRacedWrite(store, function* (q) {
      const done = yield* startIssueWorkSteps(q, request, now);
      return { key: (yield* getWorkItemSteps(q, done.itemId))!.key, waits: done.waits };
    });
    emitJobReady(store);
    return waits === null
      ? { kind: "started" }
      : { kind: "waits", url: options.workUrl?.(key) ?? null };
  } catch (error) {
    if (!(error instanceof IssueStartRefused)) throw error;
    const url = error.flow ? (options.flowsUrl?.() ?? null) : null;
    return { kind: "refused", reason: error.message, url };
  }
}

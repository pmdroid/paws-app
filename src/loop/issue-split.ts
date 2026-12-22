import type { SplitSettings } from "../repository-config";
import {
  checkSubIssueSections,
  renderSubIssue,
  ulid,
  type SubIssueDraft,
  type SubIssueSections,
} from "../core";
import {
  applyWorkItemEventSteps,
  approvedSplitCountSteps,
  cancelAdvancingJobsSteps,
  connectedRepositorySteps,
  decideIssueSplitSteps,
  enqueueOutboxOnceSteps,
  getIssueSplitSteps,
  getWorkItemRepositorySteps,
  getWorkItemSteps,
  insertIssueSplitSteps,
  issueSplitForQuestionSteps,
  listUserWorkspacesSteps,
  listWorkspaceIdsSteps,
  markRunSteps,
  ownerWorkspaceSteps,
  recordSplitFiledSteps,
  splitPartOfIssueSteps,
  splitPartsSteps,
  unfiledAutoSplitSteps,
  workStartSteps,
  workspaceMemberSteps,
  workspaceMemberUsable,
  workspaceUserIdForLinearUserSteps,
  type Db,
  type IssueSplit,
  type Q,
  type Steps,
  type WorkItemRecord,
} from "../db";
import { saveAndStartSplitChildrenSteps } from "../follow-ups";
import type { TrackerAdapter } from "../linear";
import type { StoredQuestion } from "../questions";
import { questionSession } from "./item-reads";
import { delegatorSteps, type HostTools } from "./linear-tools";
import { askSteps, restartSteps } from "./operations";

export const SPLIT_TOOL = "propose_split";

const text = (description: string) => ({ type: "string", description });

function definition(settings: SplitSettings, native: boolean) {
  const filing = native
    ? "Paws creates the sub-issues as work items in Paws that block this issue and starts them, after a person approves when the workspace asks for that."
    : "Paws files the sub-issues as Linear children that block this issue and delegates them, after a person approves when the workspace asks for that.";
  const titleLimit = native ? 200 : 255;
  return {
    name: SPLIT_TOOL,
    description: `Propose splitting this issue, when it is too big for one pull request, into at most ${settings.maxSubIssues} sub-issues. Fill every section. Each title is one line of at most ${titleLimit} characters and starts with an imperative verb. Include a change line starting with "decided:", describe the hard cases or explain why they do not apply, and give a size budget of 1 to 1000 changed lines. ${filing} This issue then stops its own work. End your turn after a successful call.`,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["subIssues", "sameFiles"],
      properties: {
        sameFiles: {
          type: "boolean",
          description:
            "True when the sub-issues touch the same files: each then waits for the one before it.",
        },
        subIssues: {
          type: "array",
          minItems: 1,
          maxItems: settings.maxSubIssues,
          items: {
            type: "object",
            additionalProperties: false,
            required: [
              "title",
              "problem",
              "evidence",
              "change",
              "hardCases",
              "acceptance",
              "leaveAlone",
              "sizeBudget",
            ],
            properties: {
              title: text(
                "Start with a capitalized verb made of letters, such as Add or Probe. Avoid words ending in ing or ed and labels such as Bug, Feature, or WIP.",
              ),
              problem: text("Problem: what is wrong or missing, and why it matters."),
              evidence: text("Evidence: files, lines, logs or measurements behind the problem."),
              change: {
                type: "array",
                items: { type: "string" },
                description:
                  'List the changes and the files they touch. Start at least one line with "decided:".',
              },
              hardCases: text(
                'Describe the hard cases, or write "n/a, because …" with the reason.',
              ),
              acceptance: {
                type: "array",
                items: { type: "string" },
                description: "Acceptance: checks that prove the change done.",
              },
              leaveAlone: text("Leave alone: what this sub-issue must not change."),
              sizeBudget: {
                type: "integer",
                minimum: 1,
                maximum: 1000,
                description: "Maximum changed lines for this sub-issue.",
              },
            },
          },
        },
      },
    },
  };
}

export async function isSubIssue(
  store: Db,
  tracker: TrackerAdapter | null,
  item: WorkItemRecord,
): Promise<boolean> {
  if (await store.run((q) => splitPartOfIssueSteps(q, item.id))) return true;
  const issueId = item.linearIssueId;
  if (issueId === null) return false;
  if (await store.run((q) => splitPartOfIssueSteps(q, issueId))) return true;
  if (!tracker?.readBriefIssue) return false;
  return tracker.readBriefIssue(item.key).then(
    (read) => read?.parent != null,
    () => true,
  );
}

export async function splitLimit(
  store: Db,
  tracker: TrackerAdapter | null,
  item: WorkItemRecord,
  /** The repository's `splits` from `.agents/paws.yaml`, with defaults. */
  settings: SplitSettings,
): Promise<number> {
  if (!settings.enabled || (await isSubIssue(store, tracker, item))) return 0;
  // Native work keeps its children in Paws; Linear work files them through the tracker.
  if (item.linearIssueId === null) return settings.maxSubIssues;
  return tracker?.createSubIssues ? settings.maxSubIssues : 0;
}

export function splitDrafts(args: Record<string, unknown>, max: number): SubIssueDraft[] {
  const parts = args["subIssues"];
  if (!Array.isArray(parts) || parts.length === 0)
    throw new Error("Propose at least one sub-issue.");
  if (parts.length > max)
    throw new Error(
      `A split names at most ${max} sub-issue${max === 1 ? "" : "s"}; this one names ${parts.length}.`,
    );
  const problems = parts.flatMap(checkSubIssueSections);
  if (problems.length > 0) throw new Error(problems.join("\n"));

  const chain = args["sameFiles"] === true;
  return (parts as SubIssueSections[]).map((part, index) => ({
    title: part.title.trim(),
    description: renderSubIssue(part),
    acceptanceCriteria: part.acceptance.map((line) => line.trim()),
    blockedBy: chain && index > 0 ? [index - 1] : [],
  }));
}

export const splitApprove = (count: number) =>
  `Split into ${count} sub-issue${count === 1 ? "" : "s"}`;
export const SPLIT_REJECT = "Keep as one issue";

export function splitQuestionBody(
  identifier: string,
  drafts: readonly SubIssueDraft[],
  native = false,
): string {
  const lines = [`The agent proposes splitting ${identifier}:`];
  for (const [index, draft] of drafts.entries()) {
    lines.push("", `**${index + 1}. ${draft.title}**`);
    if (draft.blockedBy.length) lines.push(`Waits for ${draft.blockedBy[0]! + 1}.`);
    lines.push("", draft.description, "", ...draft.acceptanceCriteria.map((l) => `- [ ] ${l}`));
  }
  lines.push(
    "",
    native
      ? `${splitApprove(drafts.length)} creates them as work in Paws under ${identifier}, blocking it, and starts them; ${identifier} then waits and is Done when they merge. ${SPLIT_REJECT} sends the agent back to the work. Any other reply goes to the agent as a change to the proposal.`
      : `${splitApprove(drafts.length)} files them under ${identifier}, blocking it, and delegates them; ${identifier} then waits and is Done when they merge. ${SPLIT_REJECT} sends the agent back to the work. Any other reply goes to the agent as a change to the proposal.`,
  );
  return lines.join("\n");
}

export type SplitToolsInput = {
  store: Db;
  tracker: TrackerAdapter | null;
  item: WorkItemRecord;
  runId: string;
  repository: string | null;
  /** The repository's `splits` from `.agents/paws.yaml`, with defaults. */
  settings: SplitSettings;
  now: () => number;
  onProposed: (runId: string) => void;
};

export async function splitToolsFor(input: SplitToolsInput): Promise<HostTools | undefined> {
  const { store, tracker, item, runId, settings } = input;
  if (!settings.enabled) return undefined;
  const native = item.linearIssueId === null;
  const sessionId = native ? questionSession(item) : item.sessionKey;
  const parentIssueId = item.linearIssueId ?? item.id;
  // Tracker-backed splitting files Linear sub-issues. Native work keeps its children in Paws.
  if (sessionId === null || (!native && !tracker?.createSubIssues)) return undefined;
  let proposed = false;
  const propose = async (args: Record<string, unknown>): Promise<string> => {
    if (proposed) throw new Error("This turn already proposed a split.");
    if (await isSubIssue(store, tracker, item))
      throw new Error("This issue is a sub-issue, and a sub-issue cannot be split.");
    const drafts = splitDrafts(args, settings.maxSubIssues);
    if (native && drafts.some((draft) => draft.title.length > 200))
      throw new Error("Keep the title under 200 characters.");
    const auto = await store.transaction(function* (q) {
      const current = yield* getWorkItemSteps(q, item.id);
      if (current?.state !== "running" || current.currentRunId !== runId)
        throw new Error("This turn is no longer current.");
      const workspaces = yield* listWorkspaceIdsSteps(q);
      const workspaceId =
        (yield* delegatorSteps(q, current))?.workspaceId ??
        (yield* ownerWorkspaceSteps(q, current.id)) ??
        (workspaces.length === 1 ? workspaces[0]! : null);
      const automatic =
        (yield* approvedSplitCountSteps(q, workspaceId)) >= settings.approvalsBeforeAuto;
      const asked = automatic
        ? null
        : yield* askSteps(
            q,
            { itemId: item.id, runId, sessionId, version: current.version },
            "split",
            splitQuestionBody(current.key, drafts, native),
            {
              options: [splitApprove(drafts.length), SPLIT_REJECT],
              reason: "split",
              now: input.now(),
            },
          );
      yield* insertIssueSplitSteps(q, {
        id: ulid(input.now()),
        itemId: item.id,
        workspaceId,
        parentIssueId: current.linearIssueId ?? parentIssueId,
        parentIdentifier: current.key,
        repository: input.repository,
        drafts,
        questionId: asked?.question.id ?? null,
        status: automatic ? "auto" : "asked",
        createdAt: input.now(),
      });
      return automatic;
    });
    proposed = true;
    input.onProposed(runId);
    return auto
      ? "Paws files and delegates the sub-issues when this turn ends. End your turn now without further changes."
      : "The split is posted for approval. End your turn now without further changes; you will be resumed if the team wants something else.";
  };
  return {
    definitions: [definition(settings, native)],
    async call(name, args) {
      if (name !== SPLIT_TOOL) return { text: `Unknown tool ${name}.`, isError: true };
      try {
        return { text: await propose(args) };
      } catch (error) {
        return { text: error instanceof Error ? error.message : String(error), isError: true };
      }
    },
  };
}

function* resolveNativeSplitActorSteps(
  q: Q,
  item: WorkItemRecord,
  decidedBy: string | null,
): Steps<{ workspaceId: string; userId: string } | null> {
  const owner = yield* ownerWorkspaceSteps(q, item.id);
  const start = yield* workStartSteps(q, item.id);
  if (decidedBy !== null) {
    let userId: string | null = null;
    if (decidedBy.startsWith("paws:")) userId = decidedBy.slice("paws:".length);
    else {
      userId = yield* workspaceUserIdForLinearUserSteps(q, decidedBy);
      if (userId === null) {
        const workspaces = yield* listUserWorkspacesSteps(q, decidedBy);
        if (workspaces.length === 1) userId = decidedBy;
      }
    }
    if (userId === null) return null;
    let workspaceId = owner;
    if (workspaceId === null) {
      const workspaces = yield* listUserWorkspacesSteps(q, userId);
      if (workspaces.length === 1) workspaceId = workspaces[0]!.id;
    }
    if (workspaceId === null) return null;
    const member = yield* workspaceMemberSteps(q, workspaceId, userId);
    if (!member || !workspaceMemberUsable(member)) return null;
    return { workspaceId, userId };
  }
  if (start !== null)
    return { workspaceId: start.workspaceId, userId: start.startedBy ?? start.proposedBy };
  return null;
}

function* startSplitSteps(q: Q, split: IssueSplit, item: WorkItemRecord, now: number) {
  if (item.state === "awaiting_input" || item.state === "running" || item.state === "verifying")
    yield* applyWorkItemEventSteps(q, item.id, "answer_completed", { now });
  if (item.currentRunId) yield* markRunSteps(q, item.currentRunId, "ended", now);
  yield* cancelAdvancingJobsSteps(q, item.id, "split", now);
  if (item.linearIssueId === null) {
    const current = (yield* getIssueSplitSteps(q, split.id)) ?? split;
    if (current.status !== "approved" && current.status !== "auto")
      throw new Error("The split is not approved.");
    const actor = yield* resolveNativeSplitActorSteps(q, item, current.decidedBy);
    if (actor === null) throw new Error("Paws could not tell who may start this split's work.");
    const bound = yield* getWorkItemRepositorySteps(q, item.id);
    const start = yield* workStartSteps(q, item.id);
    const candidate = bound
      ? `${bound.owner}/${bound.repo}`
      : (start?.repository ?? current.repository);
    let repository: string | null = null;
    if (candidate !== null) {
      if (!(yield* connectedRepositorySteps(q, actor.workspaceId, candidate)))
        throw new Error(`${candidate} is not a repository this workspace has connected.`);
      repository = candidate;
    }
    const saved = yield* saveAndStartSplitChildrenSteps(q, {
      originItemId: item.id,
      splitId: current.id,
      drafts: current.drafts,
      actor,
      repository,
      runId: item.currentRunId,
      now,
    });
    if (!saved.ok) throw new Error(saved.refusal.message);
    yield* recordSplitFiledSteps(
      q,
      current.id,
      saved.items.map((entry) => ({ id: entry.id, identifier: entry.identifier, url: null })),
      now,
    );
    return;
  }
  yield* enqueueOutboxOnceSteps(q, {
    target: "linear",
    op: "linear.split",
    orderingKey: item.sessionKey ?? item.id,
    idempotencyKey: `split:${split.id}`,
    payload: { splitId: split.id, itemId: item.id, sessionId: item.sessionKey ?? item.id },
    now,
  });
}

export function* fileAutoSplitSteps(q: Q, itemId: string, now: number): Steps<boolean> {
  const split = yield* unfiledAutoSplitSteps(q, itemId);
  const item = yield* getWorkItemSteps(q, itemId);
  if (!split || !item || item.cancelRequested) return false;
  if (item.state !== "running" && item.state !== "awaiting_input") return false;
  yield* startSplitSteps(q, split, item, now);
  return true;
}

export function* answerSplitSteps(q: Q, question: StoredQuestion, now: number): Steps<void> {
  const split = yield* issueSplitForQuestionSteps(q, question.id);
  const item = yield* getWorkItemSteps(q, question.itemId);
  if (!split || split.questionId !== question.id || !item || item.cancelRequested) return;
  const answer = (question.answer ?? "").trim().replace(/[.!]$/, "").toLowerCase();
  const approved =
    answer === splitApprove(split.drafts.length).toLowerCase() ||
    answer === "split" ||
    answer === "approve";
  if (split.status !== "asked") {
    // A repeated acceptance of the same revision finishes a native split a partial attempt left
    // undone; any other stale decision does nothing.
    if (
      approved &&
      split.status === "approved" &&
      item.linearIssueId === null &&
      item.state !== "cancelled" &&
      item.state !== "failed"
    ) {
      const parts = yield* splitPartsSteps(q, split.id);
      if (split.filedAt === null || parts.length < split.drafts.length)
        yield* startSplitSteps(q, split, item, now);
    }
    return;
  }
  if (item.state !== "awaiting_input") return;
  if (approved) {
    yield* decideIssueSplitSteps(q, split.id, "approved", question.answeredBy);
    yield* startSplitSteps(q, split, item, now);
    return;
  }
  const rejected = answer === SPLIT_REJECT.toLowerCase() || answer === "reject";
  yield* decideIssueSplitSteps(q, split.id, rejected ? "rejected" : "edited", question.answeredBy);
  yield* restartSteps(q, item, {
    reason: "answer",
    body: rejected
      ? "The team kept this issue whole and did not split it. Go on with the work as one pull request."
      : [
          "The team asked to change the proposed split before filing it.",
          `Current proposal: ${JSON.stringify(split.drafts.map(({ title }) => title))}`,
          `Requested change: ${question.answer ?? ""}`,
          `Call ${SPLIT_TOOL} again with the complete revised split, or go on with the work.`,
        ].join("\n"),
    jobKey: `split-answer:${question.id}`,
    now,
  });
}

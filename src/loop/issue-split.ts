import type { SplitSettings } from "../repository-config";
import {
  type FiledSubIssue,
  checkSubIssueSections,
  renderSubIssue,
  ulid,
  type SubIssueDraft,
  type SubIssueSections,
  repositoryIdOf,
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
  markRunSteps,
  outboxKeyExistsSteps,
  ownerWorkspaceSteps,
  recordSplitFiledSteps,
  splitPartIdForWorkSteps,
  splitPartsSteps,
  unfiledAutoSplitSteps,
  workStartSteps,
  sourcelessItemDeciderSteps,
  workspaceUserIdForLinearUserSteps,
  type Db,
  type IssueSplit,
  type Q,
  type Steps,
  type WorkItemRecord,
} from "../db";
import { dashboardIssuePath } from "../dashboard-links";
import { followUpSummary } from "./left-for-later";
import { followUpActorSteps, saveAndStartSplitChildrenSteps } from "../follow-ups";
import type { TrackerAdapter } from "../linear";
import { pawsOnlySession, type StoredQuestion } from "../questions";
import { questionSession } from "./item-reads";
import { delegatorSteps, type HostTools } from "./linear-tools";
import { askSteps, restartSteps } from "./operations";

export const SPLIT_TOOL = "propose_split";

const nativeSplitItem = (item: WorkItemRecord) =>
  pawsOnlySession(item) && (item.issue === null || !!item.issueInstance);

const text = (description: string) => ({ type: "string", description });

function definition(settings: SplitSettings) {
  const filing =
    "Paws starts each part as work in Paws, with approval when the workspace requires it. The issue waits for every part to merge.";
  const titleLimit = 200;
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
  if (await store.run((q) => splitPartIdForWorkSteps(q, item))) return true;
  const issueId = item.linearIssueId;
  if (issueId === null) return false;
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
  settings: SplitSettings,
): Promise<number> {
  if (!settings.enabled || (await isSubIssue(store, tracker, item))) return 0;
  return nativeSplitItem(item) || item.linearIssueId !== null ? settings.maxSubIssues : 0;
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

export function splitQuestionBody(identifier: string, drafts: readonly SubIssueDraft[]): string {
  const lines = [`The agent proposes splitting ${identifier}:`];
  for (const [index, draft] of drafts.entries()) {
    lines.push("", `**${index + 1}. ${draft.title}**`);
    if (draft.blockedBy.length) lines.push(`Waits for ${draft.blockedBy[0]! + 1}.`);
    lines.push("", draft.description, "", ...draft.acceptanceCriteria.map((l) => `- [ ] ${l}`));
  }
  lines.push(
    "",
    `${splitApprove(drafts.length)} creates them as work in Paws and starts them. ${identifier} waits for every part to merge. ${SPLIT_REJECT} sends the agent back to the work. Any other reply requests changes.`,
  );
  return lines.join("\n");
}

export type SplitToolsInput = {
  store: Db;
  tracker: TrackerAdapter | null;
  item: WorkItemRecord;
  runId: string;
  repository: string | null;
  settings: SplitSettings;
  now: () => number;
  onProposed: (runId: string) => void;
};

export async function splitToolsFor(input: SplitToolsInput): Promise<HostTools | undefined> {
  const { store, tracker, item, runId, settings } = input;
  if (!settings.enabled) return undefined;
  const native = nativeSplitItem(item);
  const sessionId = native ? questionSession(item) : item.sessionKey;
  const parentIssueId = item.linearIssueId ?? item.id;
  if (sessionId === null || (!native && !item.linearIssueId)) return undefined;
  let proposed = false;
  const propose = async (args: Record<string, unknown>): Promise<string> => {
    if (proposed) throw new Error("This turn already proposed a split.");
    if (await isSubIssue(store, tracker, item))
      throw new Error("This issue is a sub-issue, and a sub-issue cannot be split.");
    const drafts = splitDrafts(args, settings.maxSubIssues);
    if (drafts.some((draft) => draft.title.length > 200))
      throw new Error("Keep the title under 200 characters.");
    const auto = await store.transaction(function* (q) {
      const current = yield* getWorkItemSteps(q, item.id);
      if (
        current?.state !== "running" ||
        current.currentRunId !== runId ||
        nativeSplitItem(current) !== native
      )
        throw new Error("This turn is no longer current.");
      const workspaceId =
        (yield* delegatorSteps(q, current))?.workspaceId ??
        (native ? yield* ownerWorkspaceSteps(q, current.id) : null);
      const automatic =
        (yield* approvedSplitCountSteps(q, workspaceId)) >= settings.approvalsBeforeAuto;
      const asked = automatic
        ? null
        : yield* askSteps(
            q,
            { itemId: item.id, runId, sessionId, version: current.version },
            "split",
            splitQuestionBody(current.key, drafts),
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
      ? "Paws starts the parts in Paws when this turn ends. End your turn now without further changes."
      : "The split is posted for approval. End your turn now without further changes; you will be resumed if the team wants something else.";
  };
  return {
    definitions: [definition(settings)],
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
  const workspaceId = yield* ownerWorkspaceSteps(q, item.id);
  if (workspaceId === null) return null;
  const start = yield* workStartSteps(q, item.id);
  const userId =
    decidedBy === null
      ? (start?.startedBy ?? null)
      : decidedBy.startsWith("paws:")
        ? decidedBy.slice("paws:".length)
        : yield* workspaceUserIdForLinearUserSteps(q, decidedBy);
  if (
    userId === null ||
    !(yield* sourcelessItemDeciderSteps(q, { itemId: item.id, workspaceId, userId }))
  )
    return null;
  return { workspaceId, userId };
}

export function* startSplitSteps(
  q: Q,
  split: IssueSplit,
  item: WorkItemRecord,
  now: number,
  earlier: (FiledSubIssue | null)[] = [],
) {
  if (!nativeSplitItem(item) && item.linearIssueId === null)
    throw new Error("This issue source cannot file splits.");
  if (item.state === "awaiting_input" || item.state === "running" || item.state === "verifying")
    yield* applyWorkItemEventSteps(q, item.id, "answer_completed", { now });
  if (item.currentRunId) yield* markRunSteps(q, item.currentRunId, "ended", now);
  yield* cancelAdvancingJobsSteps(q, item.id, "split", now);
  const current = (yield* getIssueSplitSteps(q, split.id)) ?? split;
  if (current.status !== "approved" && current.status !== "auto")
    throw new Error("The split is not approved.");
  if (
    current.filedAt !== null &&
    (yield* splitPartsSteps(q, current.id)).length === current.drafts.length
  )
    return;
  const native = nativeSplitItem(item) && !item.issue;
  const actor = native
    ? yield* resolveNativeSplitActorSteps(q, item, current.decidedBy)
    : yield* followUpActorSteps(q, item, current.decidedBy);
  const drafts = current.drafts.filter((_, i) => !earlier[i]);
  const sessionId = item.sessionKey ?? item.sessionId;
  const reply = (body: string) =>
    enqueueOutboxOnceSteps(q, {
      target: "linear",
      op: "activity",
      orderingKey: sessionId,
      idempotencyKey: `split-filed:${current.id}`,
      payload: { sessionId, itemId: item.id, kind: "response", body },
      now,
    });
  if (!drafts.length) return yield* recordSplitFiledSteps(q, current.id, earlier, now);
  if (actor === null) {
    if (native) throw new Error("Paws could not tell who may start this split's work.");
    if (earlier.some(Boolean)) yield* recordSplitFiledSteps(q, current.id, earlier, now);
    yield* reply(
      followUpSummary(
        {
          ok: false,
          refusal: { reason: "not_found", message: "No workspace member could start these steps." },
        },
        drafts,
      ),
    );
    return;
  }
  const bound = yield* getWorkItemRepositorySteps(q, item.id);
  const start = yield* workStartSteps(q, item.id);
  const candidate = bound ? repositoryIdOf(bound) : (start?.repository ?? current.repository);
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
    previousIssues: earlier.map((issue) => issue?.id ?? null),
    actor,
    repository,
    runId: item.currentRunId,
    now,
  });
  if (!saved.ok) throw new Error(saved.refusal.message);
  let next = 0;
  const parts = current.drafts.map((_, i) => {
    if (earlier[i]) return earlier[i];
    const { id, identifier } = saved.items[next++]!;
    return { id, identifier, url: dashboardIssuePath(identifier) };
  });
  yield* recordSplitFiledSteps(q, current.id, parts, now);
  if (item.sessionKey || item.issueInstance)
    yield* reply(
      `Split ${item.key} into work in Paws. It waits for every part to merge.\n` +
        followUpSummary(saved, drafts),
    );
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
    if (
      approved &&
      split.status === "approved" &&
      // Invariant: Only native approvals can be retried here. Queued tracker splits must reconcile existing parts first.
      nativeSplitItem(item) &&
      !item.issue &&
      item.state !== "cancelled" &&
      item.state !== "failed"
    ) {
      const parts = yield* splitPartsSteps(q, split.id);
      if (
        (split.filedAt === null || parts.length < split.drafts.length) &&
        !(yield* outboxKeyExistsSteps(q, `split-filed:${split.id}`))
      )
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

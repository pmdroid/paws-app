import type { RepositoryBinding } from "../core";
import {
  applyWorkItemEventSteps,
  getLinkedPullSteps,
  getWorkItemSteps,
  saveLinkedPullSteps,
  type Db,
  type LinkedPullCandidate,
  type WorkItemRecord,
} from "../db";
import { canPushToRepository, readLinkedPull } from "../github";
import type { TrackerAdapter } from "../linear";
import { askSteps } from "./operations";

export const NEW_BRANCH_OPTION = "Start a new branch";

type GitHubAccess = Omit<Parameters<typeof readLinkedPull>[0], "owner" | "repo" | "number">;

export type LinkedPullInput = {
  store: Db;
  item: WorkItemRecord;
  repository: RepositoryBinding;
  enabled: () => Promise<boolean>;
  tracker: Pick<TrackerAdapter, "listIssuePullRequests"> | null;
  github: GitHubAccess | null;
  post: (body: string) => Promise<unknown>;
  now: number;
};

export async function takeLinkedPull(input: LinkedPullInput): Promise<boolean> {
  const { store, item, repository } = input;
  const save = (pull?: LinkedPullCandidate) =>
    store.transaction((q) =>
      saveLinkedPullSteps(q, item.id, pull ? { pull: { ...pull, ...repository } } : {}),
    );
  const saved = await store.run((q) => getLinkedPullSteps(q, item.id));
  if (saved?.candidates) {
    if (saved.waiting) return false;
    await save(saved.answer === null ? undefined : chosenPull(saved.answer, saved.candidates));
    return true;
  }
  if (saved) return true;
  if (
    item.linearIssueId === null ||
    !(await input.enabled()) ||
    !input.tracker?.listIssuePullRequests ||
    !input.github
  ) {
    await save();
    return true;
  }
  const { eligible, reasons } = await linkedPulls(input, input.github);
  const skipped = reasons.length === 1 ? "it" : "them";
  const outcome = eligible.length === 0 ? "starts a new branch" : `doesn't continue ${skipped}`;
  if (reasons.length > 0) await input.post(`${reasons.join("; ")}, so Paws ${outcome}.`);
  if (eligible.length <= 1) {
    await save(eligible[0]);
    return true;
  }
  return store.transaction(function* (q) {
    const current = yield* getWorkItemSteps(q, item.id);
    if (!current || current.version !== item.version || current.cancelRequested) return false;
    if (!current.sessionKey) {
      yield* saveLinkedPullSteps(q, item.id, {});
      return true;
    }
    if (current.state !== "queued" && current.state !== "running") return false;
    const running =
      current.state === "queued"
        ? yield* applyWorkItemEventSteps(q, item.id, "dispatched")
        : current;
    const { question } = yield* askSteps(
      q,
      { itemId: item.id, runId: null, sessionId: current.sessionId, version: running.version },
      "clarification",
      "Several open pull requests are linked to this issue. Which one should Paws continue?",
      {
        reason: "linked_pull_request",
        options: [...eligible.map(option), NEW_BRANCH_OPTION],
        now: input.now,
      },
    );
    yield* saveLinkedPullSteps(q, item.id, { question: { id: question.id, candidates: eligible } });
    return false;
  });
}

async function linkedPulls(input: LinkedPullInput, github: GitHubAccess) {
  const { item, repository } = input;
  const own = `${repository.owner}/${repository.repo}`.toLowerCase();
  const eligible: LinkedPullCandidate[] = [];
  const reasons: string[] = [];
  const access = () => ({
    ...github,
    ...repository,
    signal: AbortSignal.any([
      ...(github.signal ? [github.signal] : []),
      AbortSignal.timeout(10_000),
    ]),
  });
  const read = async <T>(call: () => Promise<T>) => {
    try {
      return { value: await call() };
    } catch (error) {
      if (github.signal?.aborted) throw error;
      return null;
    }
  };
  let pushable: { value: boolean } | null | undefined;
  for (const link of await input.tracker!.listIssuePullRequests!(item.linearIssueId!, {
    signal: github.signal,
  })) {
    const number = link.pullRequestNumber;
    if (link.repository !== own) {
      reasons.push(`${link.repository}#${number} is in another repository`);
      continue;
    }
    const result = await read(() => readLinkedPull({ ...access(), number }));
    const pull = result?.value;
    if (pull?.headBranch === item.branchName && !pull.fork) continue;
    if (!result) reasons.push(`#${number} could not be read from GitHub`);
    else if (!pull) reasons.push(`#${number} could not be found`);
    else if (!pull.open) reasons.push(`#${number} is closed`);
    else if (pull.fork) reasons.push(`#${number} is from a fork`);
    else if (!(pushable ??= await read(() => canPushToRepository(access())))?.value)
      reasons.push(`Paws's GitHub App can't push to #${number}`);
    else
      eligible.push({
        number,
        title: pull.title,
        headBranch: pull.headBranch,
        headSha: pull.headSha,
      });
  }
  return { eligible, reasons };
}

function option(pull: LinkedPullCandidate) {
  return `#${pull.number} ${pull.title}`;
}

function chosenPull(answer: string, candidates: readonly LinkedPullCandidate[]) {
  const exact = candidates.find((pull) => answer.trim() === option(pull));
  if (exact) return exact;
  const named = candidates.filter((pull) => new RegExp(`#${pull.number}\\b`).test(answer));
  return named.length === 1 ? named[0] : undefined;
}

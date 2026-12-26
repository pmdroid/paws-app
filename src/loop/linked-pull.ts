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
import { readyValue } from "../git";
import type { TrackerAdapter } from "../linear";
import type { CodeHost } from "../plugins";
import { askSteps } from "./operations";

export const NEW_BRANCH_OPTION = "Start a new branch";

type Changes = Pick<CodeHost["changes"], "read" | "find">;

export type LinkedPullInput = {
  store: Db;
  item: WorkItemRecord;
  repository: RepositoryBinding;
  enabled: () => Promise<boolean>;
  tracker: Pick<TrackerAdapter, "listIssuePullRequests"> | null;
  changes: Changes | null;
  canPush: (signal: AbortSignal) => Promise<boolean>;
  signal: AbortSignal;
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
    !input.changes
  ) {
    await save();
    return true;
  }
  const { eligible, reasons } = await linkedPulls(input, input.changes);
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

async function linkedPulls(input: LinkedPullInput, changes: Changes) {
  const { item, repository } = input;
  const own = `${repository.owner}/${repository.repo}`.toLowerCase();
  const eligible: LinkedPullCandidate[] = [];
  const reasons: string[] = [];
  const name = `${repository.owner}/${repository.repo}`;
  const read = async <T>(call: (signal: AbortSignal) => Promise<T>) => {
    try {
      const signal = AbortSignal.any([input.signal, AbortSignal.timeout(10_000)]);
      return { value: await call(signal) };
    } catch (error) {
      if (input.signal.aborted) throw error;
      return null;
    }
  };
  const readPull = (number: number) =>
    read(async (signal) => {
      const pull = readyValue(await changes.read({ repository: name, number }, { signal }));
      if (pull?.state !== "open") return pull && { ...pull, fork: false };
      // Why: The code host lists only the repository's own branches, so a change that isn't listed comes from a fork.
      const listed = readyValue(await changes.find(name, pull.head.branch, { signal }));
      return { ...pull, fork: !listed.some(({ ref }) => ref.number === number) };
    });
  let pushable: { value: boolean } | null | undefined;
  for (const link of await input.tracker!.listIssuePullRequests!(item.linearIssueId!, {
    signal: input.signal,
  })) {
    const number = link.pullRequestNumber;
    if (link.repository !== own) {
      reasons.push(`${link.repository}#${number} is in another repository`);
      continue;
    }
    const result = await readPull(number);
    const pull = result?.value;
    if (pull?.head.branch === item.branchName && !pull.fork) continue;
    if (!result) reasons.push(`#${number} could not be read from GitHub`);
    else if (!pull) reasons.push(`#${number} could not be found`);
    else if (pull.state !== "open") reasons.push(`#${number} is closed`);
    else if (pull.fork) reasons.push(`#${number} is from a fork`);
    else if (!(pushable ??= await read(input.canPush))?.value)
      reasons.push(`Paws's GitHub App can't push to #${number}`);
    else
      eligible.push({
        number,
        title: pull.title,
        headBranch: pull.head.branch,
        headSha: pull.head.commit,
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

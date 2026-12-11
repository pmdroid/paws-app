import type { RepositoryBinding } from "../core";
import {
  getLinkedPullSteps,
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
  begin: (item: WorkItemRecord) => Promise<WorkItemRecord | null>;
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
    if (saved.answer === null) return false;
    await save(chosenPull(saved.answer, saved.candidates));
    return true;
  }
  if (saved) return true;
  if (!(await input.enabled()) || !input.tracker?.listIssuePullRequests || !input.github) {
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
  const running = await input.begin(item);
  if (!running) return false;
  const sessionId = running.sessionKey;
  if (!sessionId) {
    await save();
    return true;
  }
  await store.transaction(function* (q) {
    const { question } = yield* askSteps(
      q,
      { itemId: item.id, runId: null, sessionId, version: running.version },
      "clarification",
      "Several open pull requests are linked to this issue. Which one should Paws continue?",
      {
        reason: "linked_pull_request",
        options: [...eligible.map((pull) => `#${pull.number} ${pull.title}`), NEW_BRANCH_OPTION],
        now: input.now,
      },
    );
    yield* saveLinkedPullSteps(q, item.id, { question: { id: question.id, candidates: eligible } });
  });
  return false;
}

async function linkedPulls(input: LinkedPullInput, github: GitHubAccess) {
  const { item, repository } = input;
  const own = `${repository.owner}/${repository.repo}`.toLowerCase();
  const eligible: LinkedPullCandidate[] = [];
  const reasons: string[] = [];
  let pushable: boolean | undefined;
  for (const link of await input.tracker!.listIssuePullRequests!(item.linearIssueId, {
    signal: github.signal,
  })) {
    const number = link.pullRequestNumber;
    if (link.repository !== own) {
      reasons.push(`${link.repository}#${number} is in another repository`);
      continue;
    }
    const pull = await readLinkedPull({ ...github, ...repository, number });
    if (pull?.headBranch === item.branchName && !pull.fork) continue;
    if (pull === null) reasons.push(`#${number} could not be found`);
    else if (!pull.open) reasons.push(`#${number} is closed`);
    else if (pull.fork) reasons.push(`#${number} is from a fork`);
    else if (!(pushable ??= await canPushToRepository({ ...github, ...repository })))
      reasons.push(`Paws's GitHub App can't push to #${number}`);
    else eligible.push({ ...pull, number });
  }
  return { eligible, reasons };
}

function chosenPull(answer: string, candidates: readonly LinkedPullCandidate[]) {
  return candidates.find((pull) => /^\s*#?(\d+)\b/.exec(answer)?.[1] === String(pull.number));
}

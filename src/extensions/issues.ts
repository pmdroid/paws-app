import { createHash, randomUUID } from "node:crypto";
import { repositoryIdOf } from "../core";
import {
  claimPluginIssueSteps,
  finishPluginIssueSteps,
  getWorkItemRepositorySteps,
  itemWorkspaceIdsSteps,
  sourceIssueOfItemSteps,
  type Db,
} from "../db";
import type { IssueAnswer, IssueCreateRequest, IssueProvider } from "../plugins";
import { issueWords, sendNewIssue } from "../tracker-issues";
import type { CreateIssue } from "./own";

const DAILY = 20;
const DAY_MS = 24 * 60 * 60_000;
/* Invariant: Longer than the three calls and the wait of one request together. */
const LOCK_MS = 5 * 60_000;
const KEY_CHARS = 200;

type Refusal = Extract<IssueAnswer, { kind: "refused" }>["why"];
const refused = (why: Refusal, reason: string): IssueAnswer => ({ kind: "refused", why, reason });
const UNCERTAIN: IssueAnswer = {
  kind: "uncertain",
  reason:
    "The tracker's answer got lost, and Paws can't find the issue. Look in the tracker. If it isn't there, ask again with a new key.",
};

export function createPluginIssues(options: {
  store: Db;
  provider: (instance: string) => IssueProvider | undefined;
  /* Why: The work's page, or null when Paws has no public address. */
  workUrl: (itemId: string) => string | null;
  now?: () => number;
  wait?: (ms: number) => Promise<unknown>;
}): CreateIssue {
  const { store } = options;
  const now = options.now ?? Date.now;
  const running = new Map<string, Promise<IssueAnswer>>();

  /* Invariant: It runs on when the plugin's own time is over, so an issue that was made is also saved. */
  async function send(
    provider: IssueProvider,
    request: IssueCreateRequest,
    checkFrom: number | null,
  ): Promise<IssueAnswer> {
    const finish = (result: Parameters<typeof finishPluginIssueSteps>[2]) =>
      store.run((q) => finishPluginIssueSteps(q, request.id, result));
    const result = await sendNewIssue(provider, request, checkFrom, options);
    if (result.kind === "created") {
      const { key, url } = result;
      await finish({ state: "created", issueKey: key, issueUrl: url, updatedAt: now() });
      return { kind: "created", key, url };
    }
    if (result.kind === "uncertain") {
      await finish({ state: "uncertain", updatedAt: now() });
      return UNCERTAIN;
    }
    // Invariant: After a lost answer the next ask looks for the issue first. Without one it sends again.
    await finish({ lockedUntil: result.sure ? null : 0 });
    return refused("unavailable", result.reason);
  }

  return async (owner, place, issue) => {
    const title = issue.title.replace(/\s+/g, " ").trim();
    if (!title || !issue.key || issue.key.length > KEY_CHARS)
      return refused(
        "unavailable",
        `An issue needs a title, and a key of 1 to ${KEY_CHARS} characters.`,
      );
    const { itemId } = issue;
    const repositoryOf = place.repository?.toLowerCase() ?? null;
    const work = await store.run(function* (q) {
      const workspace = (yield* itemWorkspaceIdsSteps(q, [itemId])).get(itemId);
      const binding = yield* getWorkItemRepositorySteps(q, itemId);
      const repository = binding ? repositoryIdOf(binding).toLowerCase() : null;
      // Security: A plugin names only work of its own workspace and of the repository that this call is about.
      if (workspace !== owner.workspaceId || repository !== repositoryOf) return null;
      return { source: yield* sourceIssueOfItemSteps(q, itemId) };
    });
    if (!work) return refused("unavailable", "Paws knows no such work in this repository.");
    const { source } = work;
    if (!source) return refused("no_tracker", "This work has no issue in a connected tracker.");

    const provider = options.provider(source.instance);
    if (!provider) return refused("no_tracker", "The tracker of this work isn't connected.");
    if (!provider.create)
      return refused("unsupported", "Paws can't create issues in this tracker yet.");
    if (!(await provider.connection()).connected)
      return refused("unavailable", "The connection to the tracker doesn't work right now.");

    const started = now();
    const claim = await store.transaction((q) =>
      claimPluginIssueSteps(
        q,
        owner,
        {
          // Why: Two repositories may use the same key for different issues.
          key: `${repositoryOf ?? ""}:${issue.key}`,
          requestId: randomUUID(),
          contentHash: createHash("sha256")
            .update(JSON.stringify([title, issue.body]))
            .digest("hex"),
          provider: source.provider,
          itemId,
        },
        {
          now: started,
          lockedUntil: started + LOCK_MS,
          dayStart: started - DAY_MS,
          daily: DAILY,
        },
      ),
    );
    if (claim.kind === "conflict")
      return refused("conflict", "This key was already used for an issue with another text.");
    if (claim.kind === "limit")
      return refused(
        "daily_limit",
        `This plugin already asked for ${DAILY} issues in the last 24 hours.`,
      );
    if (claim.kind === "known") {
      const { state, issueKey, issueUrl, requestId } = claim.row;
      if (state === "uncertain") return UNCERTAIN;
      if (state === "created") return { kind: "exists", key: issueKey!, url: issueUrl! };
      const answer = await running.get(requestId);
      if (!answer)
        return refused("unavailable", "Paws is creating this issue right now. Ask again later.");
      return answer.kind === "created" ? { ...answer, kind: "exists" } : answer;
    }

    const { requestId, checkFrom } = claim;
    const answer = send(
      provider,
      {
        id: requestId,
        sourceId: source.externalId,
        ...issueWords(title, issue.body),
        workUrl: options.workUrl(itemId),
      },
      checkFrom,
    ).finally(() => running.delete(requestId));
    running.set(requestId, answer);
    return answer;
  };
}

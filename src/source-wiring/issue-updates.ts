import { dashboardIssuePath } from "../dashboard-links";
import {
  OutboxFinalDisposition,
  linkFollowUpIssueSteps,
  sourceIssueOfItemSteps,
  unfiledFollowUpsSteps,
  type Db,
  type IssueSourceDelivery,
  type IssueSourceUpdate,
  type OutboxDeliveryContext,
  type OutboxRow,
} from "../db";
import { journalCaught } from "../journal";
import type { IssueProvider } from "../plugins";

const TIMEOUT_MS = 30_000;

type FollowUps = Extract<IssueSourceUpdate, { kind: "follow_ups" }>;

/**
 * Files follow-up work in the source its origin came from, and ties each piece still waiting in
 * Paws to its issue. A source that can't file issues leaves the work in Paws only.
 */
async function fileFollowUps(
  store: Db,
  provider: IssueProvider,
  input: {
    itemId: string;
    instance: string;
    externalId: string;
    update: FollowUps;
    signal: AbortSignal;
  },
): Promise<void> {
  const { itemId, instance, externalId, update, signal } = input;
  const { key, from, repository, drafts, itemIds } = update;
  if (!provider.fileFollowUps) return;
  // Someone started or dismissed all of it before the source got it.
  if ((await store.run((q) => unfiledFollowUpsSteps(q, itemIds))).length === 0) return;
  const filed = await provider.fileFollowUps(
    { key, externalId, kind: from, repository, drafts },
    { signal },
  );
  await store.transaction(function* (q) {
    const origin = yield* sourceIssueOfItemSteps(q, itemId);
    if (!origin) return;
    for (const [index, issue] of filed.entries())
      if (itemIds[index])
        yield* linkFollowUpIssueSteps(q, itemIds[index], instance, {
          provider: origin.provider,
          externalId: issue.externalId,
          key: issue.key,
          ...(issue.url ? { url: issue.url } : {}),
        });
  });
}

/**
 * Hands queued updates to the source of an item's issue. The outbox retries a failed one and holds
 * the item's later updates until it is delivered or out of tries.
 */
export function issueUpdateDeliverer(options: {
  provider: (instance: string) => IssueProvider | undefined;
  publicUrl: string | null;
  store: Db;
}) {
  return async (row: OutboxRow, context: OutboxDeliveryContext): Promise<void> => {
    const { itemId, instance, externalId, update } = row.payload as IssueSourceDelivery;
    const signal = AbortSignal.any([context.signal, AbortSignal.timeout(TIMEOUT_MS)]);
    try {
      const provider = options.provider(instance);
      if (provider === undefined) throw new Error("The issue's source is not connected.");
      if (update.kind === "status")
        return await provider.setStatus(externalId, update.status, { signal });
      if (update.kind === "pull_request") {
        const { repository, number, url, state } = update;
        return await provider.linkPullRequest(
          externalId,
          { repository, number, url, state },
          { signal },
        );
      }
      if (update.kind === "follow_ups")
        return await fileFollowUps(options.store, provider, {
          itemId,
          instance,
          externalId,
          update,
          signal,
        });
      // Without a public address there is no page to link to.
      if (options.publicUrl === null) return;
      const url = `${options.publicUrl.replace(/\/+$/, "")}${dashboardIssuePath(itemId)}`;
      await provider.postSessionLink(externalId, { url, title: update.title }, { signal });
    } catch (error) {
      if (row.attempts < row.maxAttempts) throw error;
      journalCaught(error, "sourceWiring.issueUpdate", itemId, `gave up on ${update.kind}`);
      throw new OutboxFinalDisposition("dropped", "The issue's source kept refusing the update.");
    }
  };
}

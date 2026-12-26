import { dashboardIssuePath } from "../dashboard-links";
import {
  OutboxFinalDisposition,
  OutboxWait,
  type IssueSourceDelivery,
  type OutboxDeliveryContext,
  type OutboxRow,
} from "../db";
import { journalCaught } from "../journal";
import type { IssueProvider } from "../plugins";

const TIMEOUT_MS = 30_000;
const PLUGIN_RETRY_MS = 5 * 60_000;

/* Invariant: Hands queued updates to the source of an item's issue. The outbox retries a failed one and holds the item's later updates until it is delivered or out of tries. While the plugin of a connected source is missing, its updates wait and keep their tries. */
export function issueUpdateDeliverer(options: {
  provider: (instance: string) => IssueProvider | undefined;
  awaitsPlugin: (itemId: string) => Promise<boolean>;
  publicUrl: string | null;
}) {
  return async (row: OutboxRow, context: OutboxDeliveryContext): Promise<void> => {
    const { itemId, instance, externalId, update } = row.payload as IssueSourceDelivery;
    // Invariant: Legacy filing rows refer to items already saved in Paws. Retire them without contacting a plugin.
    if (update.kind === "follow_ups") return;
    const provider = options.provider(instance);
    if (provider === undefined && (await options.awaitsPlugin(itemId)))
      throw new OutboxWait("The plugin of the issue's source isn't running.", PLUGIN_RETRY_MS);
    const signal = AbortSignal.any([context.signal, AbortSignal.timeout(TIMEOUT_MS)]);
    try {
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
      // Invariant: Without a public address there is no page to link to.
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

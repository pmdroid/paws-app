import { sourceBlockedWorkSteps, type Db, type DependencyNode } from "../db";
import { checkBlockerHolds, type RunnerReleases, type RunningDeploy } from "../intake";
import { issueBlockers } from "../issue-intake";
import { journalCaught } from "../journal";
import type { IssueProvider } from "../plugins";
import { refreshWorkBlockers } from "../work-start";

export const BLOCKER_HOLD_CHECK_MS = 2 * 60_000;
/** The most waiting items whose blockers one check reads again, for each install. */
const MAX_RECHECKS = 25;

/** Whether a blocker labelled for a runner release or a deploy still holds its dependents. */
export function createBlockerHolds(options: {
  store: Db;
  provider: (instance: string) => IssueProvider | undefined;
  /** The installs in use. */
  instances?: () => readonly string[];
  releases?: RunnerReleases;
  deployed?: RunningDeploy;
  now?: () => number;
}) {
  const { store } = options;
  const now = options.now ?? Date.now;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let checking: Promise<void> | undefined;
  let stopped = true;
  const rechecked = new Map<string, string>();

  type Blocked = { instance: string; provider: string; externalId: string };
  async function reread({ instance, provider, externalId }: Blocked) {
    const blockersReadAt = now();
    const found = await options.provider(instance)?.dependencies?.(externalId);
    if (!found) return;
    await refreshWorkBlockers(store, {
      instance,
      issue: { provider, externalId },
      blockedBy: issueBlockers(found),
      blockersReadAt,
    });
  }

  /** Reads the labels of a blocker that closed, so a late one still holds its dependents. */
  async function blockerClosed(blocker: DependencyNode, instance: string) {
    for (const work of await store.run((q) => sourceBlockedWorkSteps(q, blocker)))
      if (work.instance === instance) await reread(work);
  }

  /** Work of sources that don't report a closed blocker, a limited number each time, in turn. */
  async function recheckWaiting() {
    for (const instance of options.instances?.() ?? []) {
      if (!options.provider(instance)?.recheckBlockers) continue;
      const waiting = await store.run((q) => sourceBlockedWorkSteps(q, { waitingIn: instance }));
      const last = rechecked.get(instance) ?? "";
      const after = waiting.findIndex(({ itemId }) => itemId > last);
      const start = Math.max(after, 0);
      const next = [...waiting.slice(start), ...waiting.slice(0, start)].slice(0, MAX_RECHECKS);
      for (const work of next) {
        rechecked.set(instance, work.itemId);
        await reread(work).catch((error: unknown) =>
          journalCaught(error, "blockerHolds.recheck", work.itemId),
        );
      }
    }
  }

  async function check() {
    await recheckWaiting();
    for (const work of await store.run((q) => sourceBlockedWorkSteps(q, null))) {
      try {
        await reread(work);
        await checkBlockerHolds(store, work.itemId, options);
      } catch (error) {
        journalCaught(error, "blockerHolds.check", work.itemId);
      }
    }
  }

  function schedule(delay: number) {
    if (stopped) return;
    timer = setTimeout(() => {
      checking = check()
        .catch((error: unknown) => journalCaught(error, "blockerHolds.check", null))
        .finally(() => schedule(BLOCKER_HOLD_CHECK_MS));
    }, delay);
    timer.unref?.();
  }

  return {
    blockerClosed,
    check,
    start() {
      stopped = false;
      schedule(0);
    },
    async stop() {
      stopped = true;
      clearTimeout(timer);
      await checking;
    },
  };
}

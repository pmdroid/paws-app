import { listWorkItems } from "../../src/db";
import { intakeDelegatedIssue } from "../../src/intake";
import { createFakeTracker, createInboxStore, createLinearIntake } from "../../src/linear";
import { tempStore } from "../pglite";
import { waitFor } from "../wait-for";
import type { Proof } from "./harness";

export default {
  covers: ["src/linear/intake-queue.ts", "src/loop/linear-task-access.ts"],
  summary: "Eight delegated sessions receive their first activity while Linear reads are blocked.",
  agent: () => [],
  async run(proof) {
    const { db, close } = await tempStore();
    const ids = Array.from({ length: 8 }, (_, index) => `issue-${index}`);
    const tracker = createFakeTracker(
      ids.map((id) => ({
        linearIssueId: id,
        identifier: id,
        title: id,
        description: null,
        subIssues: [],
      })),
    );
    const store = createInboxStore(db);
    const reads: { id: string; acknowledged: boolean }[] = [];
    const release = Promise.withResolvers<void>();
    const { queue, onEvent } = createLinearIntake({
      store,
      tracker: {
        ...tracker,
        async loadEpic(id) {
          reads.push({
            id,
            acknowledged: tracker.progress.some((update) => update.sessionId === id),
          });
          await release.promise;
          return tracker.loadEpic(id);
        },
      },
      signal: new AbortController().signal,
      beforeAcknowledgement: async () => true,
      beforeEvent: async (event) => event.issueId !== ids[7],
      followUp: async (event, prefetchedTracker) => {
        await intakeDelegatedIssue(db, prefetchedTracker!, {
          linearIssueId: event.issueId!,
          sessionId: event.sessionId,
          acknowledged: true,
        });
      },
    });
    try {
      for (const id of ids) {
        const event = {
          dedupeKey: `session:${id}:created`,
          deliveryId: id,
          source: "webhook",
          action: "created",
          sessionId: id,
          issueId: id,
          activityId: null,
          body: null,
          signal: null,
          updatedAtMs: Date.now(),
          payload: "{}",
        } as const;
        await store.commit(event);
        queue.arrive(event);
      }
      const acknowledgements = () =>
        tracker.progress.filter(({ body }) => body === "Picked up this issue.");
      await waitFor(() => acknowledgements().length === ids.length && reads.length > 0);
      proof.expect(
        "all eight sessions are acknowledged while intake reads are pending",
        (await listWorkItems(db)).length === 0,
        acknowledgements(),
      );
      release.resolve();
      await queue.idle();
      proof.expect(
        "each session is acknowledged once before its first read",
        reads.length === ids.length &&
          reads.every(({ acknowledged }) => acknowledged) &&
          new Set(acknowledgements().map(({ sessionId }) => sessionId)).size === ids.length,
        reads,
      );
      const items = await listWorkItems(db);
      proof.expect(
        "only the seven authorized sessions create work",
        items.length === 7 && items.every(({ linearIssueId }) => linearIssueId !== ids[7]),
        items,
      );
    } finally {
      release.resolve();
      await queue.stop();
      await onEvent.close();
      await close();
    }
  },
} satisfies Proof;

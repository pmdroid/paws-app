import { systemClock } from "../../src/core";
import { JobLoop, listWorkItems, OutboxDispatcher } from "../../src/db";
import { createFakeTracker, createInboxStore, createLinearIntake } from "../../src/linear";
import { attachOrchestrator } from "../../src/loop";
import { tempHome } from "../helpers";
import { tempStore } from "../pglite";
import { waitFor } from "../wait-for";
import type { Proof } from "./harness";

export default {
  covers: ["src/linear/intake-queue.ts", "src/loop/linear-task-access.ts"],
  summary:
    "Delegations are acknowledged before intake reads, with an explanation for a late reply.",
  agent: () => [],
  async run(proof) {
    const { db, close } = await tempStore();
    const ids = Array.from({ length: 6 }, (_, index) => `issue-${index}`);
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
    const loop = attachOrchestrator({
      store: db,
      tracker,
      pawsRoot: tempHome(),
      outbox: new OutboxDispatcher(db, systemClock),
      jobs: new JobLoop(db, systemClock),
    });
    const release = Promise.withResolvers<void>();
    let reads = 0;
    const { queue, onEvent } = createLinearIntake({
      store,
      tracker,
      signal: new AbortController().signal,
      beforeAcknowledgement: async () => true,
      progressReporter: (event) => loop.sessionProgressReporter(event, true),
      beforeEvent: async (event) => {
        if (!tracker.progress.some(({ sessionId }) => sessionId === event.sessionId))
          throw new Error("Linear read started before acknowledgement");
        reads++;
        await release.promise;
        return event.issueId !== ids[5];
      },
      followUp: (event, _tracker, enriched) =>
        loop.onLinearEvent(event, { enriched, awaitAdmission: false }),
      cancelWebhookIntake: (id) => loop.cancelWebhookIntake(id),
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
          payload: JSON.stringify({
            agentSession: {
              createdAt: new Date(Date.now() - 25_000).toISOString(),
              issue: { id, identifier: id, title: id },
            },
          }),
        } as const;
        await store.commit(event);
        queue.arrive(event);
      }
      const acks = () => tracker.progress.filter(({ body }) => body.includes("this reply is late"));
      await waitFor(() => acks().length === ids.length && reads > 0);
      const accepted = await listWorkItems(db);
      proof.expect(
        "all six sessions have one acknowledgement and a queued item",
        new Set(acks().map(({ sessionId }) => sessionId)).size === ids.length &&
          accepted.length === ids.length &&
          accepted.every(({ state }) => state === "queued"),
        accepted.map(({ id, state }) => ({ id, state })),
      );
      release.resolve();
      await queue.idle();
      const items = await listWorkItems(db);
      proof.expect(
        "the denied item is cancelled and every accepted item keeps its identity",
        reads === 6 &&
          items.length === 6 &&
          items.every(
            ({ id, state, linearIssueId }) =>
              accepted.some((item) => item.id === id) &&
              state === (linearIssueId === ids[5] ? "cancelled" : "queued"),
          ),
        items.map(({ id, state }) => ({ id, state })),
      );
    } finally {
      release.resolve();
      await queue.stop();
      await onEvent.close();
      await loop.shutdown();
      await close();
    }
  },
} satisfies Proof;

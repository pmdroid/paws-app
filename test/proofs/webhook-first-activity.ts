import { systemClock } from "../../src/core";
import { JobLoop, listWorkItems, OutboxDispatcher } from "../../src/db";
import {
  createFakeLinearAccessReads,
  createFakeTracker,
  createInboxStore,
  createLinearIntake,
} from "../../src/linear";
import { attachOrchestrator, LinearTaskAccess } from "../../src/loop";
import { tempHome } from "../helpers";
import { tempStore } from "../pglite";
import { waitFor } from "../wait-for";
import type { Proof } from "./harness";

export default {
  covers: ["src/linear/intake-queue.ts", "src/loop/linear-task-access.ts"],
  summary:
    "Matching delegation payloads get an acknowledgement before intake reads, even when the reply is late.",
  agent: () => [],
  async run(proof) {
    const { db, close } = await tempStore();
    const ids = Array.from({ length: 4 }, (_, index) => `issue-${index}`);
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
    const scope = { organizationId: "org", appUserId: "app", oauthClientId: "client" };
    const access = createFakeLinearAccessReads({
      installation: scope,
      sessions: [{ ...scope, sessionId: ids[1]!, issueId: ids[1]!, teamId: "team" }],
    });
    const gate = new LinearTaskAccess(db, {
      ...scope,
      access: access.adapter,
      lifecycle: null,
      stopSession: function* () {},
    });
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
      beforeAcknowledgement: (event, request) => gate.accept(event, request, "acknowledge"),
      progressReporter: (event) => loop.sessionProgressReporter(event, true),
      beforeEvent: async (event) => {
        if (!tracker.progress.some(({ sessionId }) => sessionId === event.sessionId))
          throw new Error("Linear read started before acknowledgement");
        reads++;
        await release.promise;
        return event.issueId !== ids[3];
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
            ...scope,
            appUserId: id === ids[1] ? undefined : id === ids[2] ? "foreign" : scope.appUserId,
            type: "AgentSessionEvent",
            agentSession: {
              id,
              createdAt: new Date(Date.now() - (id === ids[0] ? 25_000 : 3_000)).toISOString(),
              issue: { id, identifier: id, title: id, teamId: "team" },
            },
          }),
        } as const;
        await store.commit(event);
        queue.arrive(event);
      }
      await waitFor(() => reads === 3);
      proof.expect(
        "only the payload missing an installation ID needs the API",
        access.calls.length === 1 && access.calls[0]?.id === ids[1],
        access.calls,
      );
      const accepted = await listWorkItems(db);
      proof.expect(
        "the three accepted sessions have queued items while the reads are held",
        tracker.progress.some(({ body }) => body.includes("this reply is late")) &&
          tracker.progress.some(({ body }) => body === "Picked up this issue.") &&
          accepted.length === 3 &&
          accepted.every(({ state }) => state === "queued"),
        accepted.map(({ id, state }) => ({ id, state })),
      );
      release.resolve();
      await queue.idle();
      const items = await listWorkItems(db);
      proof.expect(
        "the denied item is cancelled and every accepted item keeps its identity",
        items.length === 3 &&
          items.every(
            ({ id, state, linearIssueId }) =>
              accepted.some((item) => item.id === id) &&
              state === (linearIssueId === ids[3] ? "cancelled" : "queued"),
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

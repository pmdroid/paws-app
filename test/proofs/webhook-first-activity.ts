import { systemClock } from "../../src/core";
import {
  JobLoop,
  listWorkItems,
  OutboxDispatcher,
  recordLinearInstallation,
  revokeLinearInstallation,
  restoreLinearInstallation,
} from "../../src/db";
import { createFakeTracker, createInboxStore, createLinearIntake } from "../../src/linear";
import { attachOrchestrator } from "../../src/loop";
import { tempHome } from "../helpers";
import { tempStore } from "../pglite";
import { waitFor } from "../wait-for";
import type { Proof } from "./harness";

export default {
  covers: [
    "src/linear/intake-queue.ts",
    "src/loop/linear-task-access.ts",
    "src/db/linear-access.ts",
  ],
  summary:
    "Eight sessions are acknowledged before enrichment, including one whose acknowledgement failed before reconnect.",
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
    const home = tempHome();
    const postProgress = tracker.postProgress.bind(tracker);
    let outage = true;
    tracker.postProgress = async (update, request) => {
      if (outage && update.sessionId === ids[0]) throw new Error("Linear unavailable");
      return postProgress(update, request);
    };
    const loop = attachOrchestrator({
      store: db,
      tracker,
      pawsRoot: home,
      outbox: new OutboxDispatcher(db, systemClock),
      jobs: new JobLoop(db, systemClock),
    });
    const release = Promise.withResolvers<void>();
    let reads = 0;
    const { queue, onEvent } = createLinearIntake({
      store,
      tracker,
      signal: new AbortController().signal,
      concurrency: ids.length,
      beforeAcknowledgement: async () => true,
      progressReporter: (event) => loop.sessionProgressReporter(event, true),
      beforeEvent: async (event) => {
        if (!tracker.progress.some(({ sessionId }) => sessionId === event.sessionId))
          throw new Error("Linear read started before acknowledgement");
        reads++;
        await release.promise;
        return event.issueId !== ids[7];
      },
      followUp: (event, _tracker, enriched) =>
        loop.onLinearEvent(event, { enriched, awaitAdmission: false }),
      cancelWebhookIntake: (id) => loop.cancelWebhookIntake(id),
    });
    try {
      for (const id of ids) {
        const issue = { id, identifier: id, title: id };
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
            agentSession: { issue, createdAt: new Date(0).toISOString() },
          }),
        } as const;
        if (id === ids[0]) {
          const failure = await onEvent(event).catch((error: unknown) => String(error));
          proof.expect(
            "the failed acknowledgement is pending",
            String(failure).includes("Linear acknowledgement has not been delivered"),
            failure,
          );
          const scope = { organizationId: "org", oauthClientId: "client", appUserId: "app" };
          await recordLinearInstallation(db, {
            ...scope,
            sessionId: id,
            teamId: "team",
            observedAtMs: 1,
          });
          await revokeLinearInstallation(db, { ...scope, eventKey: "revoked", createdAtMs: 2 });
          outage = !(await restoreLinearInstallation(db, {
            ...scope,
            generation: 1,
            grantStartedAtMs: 3,
            credentialFingerprint: "new-grant",
          }));
        }
        await store.commit(event);
        queue.arrive(event);
      }
      const acks = () => tracker.progress.filter(({ body }) => body.includes("this reply is late"));
      await waitFor(() => acks().length === ids.length && reads > 0);
      const accepted = await listWorkItems(db);
      proof.expect(
        "all eight sessions have one acknowledgement and a queued item",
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
        reads === 8 &&
          items.find(({ sessionKey }) => sessionKey === ids[0])?.taskKey?.startsWith("session:") ===
            true &&
          items.length === 8 &&
          items.every(
            ({ id, state, linearIssueId }) =>
              accepted.some((item) => item.id === id) &&
              state === (linearIssueId === ids[7] ? "cancelled" : "queued"),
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

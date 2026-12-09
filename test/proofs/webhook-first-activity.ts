import { FakeClock } from "../../src/core";
import {
  JobLoop,
  listOutbox,
  listWorkItems,
  OutboxDispatcher,
  recordLinearInstallation,
  revokeLinearInstallation,
  restoreLinearInstallation,
} from "../../src/db";
import {
  INTAKE_CONCURRENCY,
  FIRST_ACTIVITY_BODY,
  createFakeTracker,
  createInboxStore,
  createLinearIntake,
} from "../../src/linear";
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
  summary: "A new session is acknowledged while every intake slot is held by enrichment.",
  agent: () => [],
  async run(proof) {
    const { db, close } = await tempStore();
    const ids = Array.from({ length: INTAKE_CONCURRENCY + 1 }, (_, index) => `issue-${index}`);
    const last = ids.at(-1)!;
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
    const clock = new FakeClock(Date.now());
    const postProgress = tracker.postProgress.bind(tracker);
    let outage = true;
    tracker.postProgress = async (update, request) => {
      const existing = tracker.progress.find(({ id }) => id === update.id);
      if (existing) {
        if (existing.body !== update.body) throw new Error("Linear activity content changed");
        if (!request?.reconcile) throw new Error("Linear activity ID already exists");
        return;
      }
      await postProgress(update, request);
      if (outage && update.sessionId === ids[0])
        throw new DOMException(
          "Linear created the activity but the response timed out",
          "TimeoutError",
        );
    };
    const loop = attachOrchestrator({
      store: db,
      tracker,
      pawsRoot: home,
      outbox: new OutboxDispatcher(db, clock),
      jobs: new JobLoop(db, clock),
      clock,
    });
    const release = Promise.withResolvers<void>();
    let reads = 0;
    const { queue, onEvent } = createLinearIntake({
      store,
      tracker,
      now: () => clock.now(),
      signal: new AbortController().signal,
      beforeAcknowledgement: async () => true,
      progressReporter: (event) => loop.sessionProgressReporter(event, true),
      beforeEvent: async (event) => {
        if (!tracker.progress.some(({ sessionId }) => sessionId === event.sessionId))
          throw new Error("Linear read started before acknowledgement");
        reads++;
        await release.promise;
        return event.issueId !== last;
      },
      followUp: (event, _tracker, enriched) =>
        loop.onLinearEvent(event, { enriched, awaitAdmission: false }),
      cancelWebhookIntake: (id) => loop.cancelWebhookIntake(id),
    });
    try {
      for (const id of ids) {
        if (id === last) await waitFor(() => reads === INTAKE_CONCURRENCY);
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
            agentSession: {
              issue,
              createdAt: new Date(clock.now() - (id === ids[0] ? 7_000 : 25_000)).toISOString(),
            },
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
          clock.advance(5_000);
        }
        await store.commit(event);
        queue.arrive(event);
      }
      const acks = () =>
        tracker.progress.filter(({ body }) => body.startsWith(FIRST_ACTIVITY_BODY));
      await waitFor(
        async () => (await listOutbox(db, ids[0])).some(({ status }) => status === "sent"),
        {
          what: "the timed-out acknowledgement to reconcile",
        },
      );
      await waitFor(() => acks().length === ids.length);
      const accepted = await listWorkItems(db);
      proof.expect(
        "the acknowledgement whose response timed out reconciles with its original text",
        acks().filter(({ sessionId }) => sessionId === ids[0]).length === 1 &&
          acks().find(({ sessionId }) => sessionId === ids[0])?.body === FIRST_ACTIVITY_BODY &&
          acks().filter(({ body }) => body.includes("this reply is late")).length ===
            ids.length - 1,
        acks(),
      );
      proof.expect(
        "all sessions have one acknowledgement and a queued item while all intake slots are held",
        new Set(acks().map(({ sessionId }) => sessionId)).size === ids.length &&
          reads === INTAKE_CONCURRENCY &&
          accepted.length === ids.length &&
          accepted.every(({ state }) => state === "queued"),
        accepted.map(({ id, state }) => ({ id, state })),
      );
      release.resolve();
      await queue.idle();
      const items = await listWorkItems(db);
      proof.expect(
        "the denied item is cancelled and every accepted item keeps its identity",
        reads === ids.length &&
          items.find(({ sessionKey }) => sessionKey === ids[0])?.taskKey?.startsWith("session:") ===
            true &&
          items.length === ids.length &&
          items.every(
            ({ id, state, linearIssueId }) =>
              accepted.some((item) => item.id === id) &&
              state === (linearIssueId === last ? "cancelled" : "queued"),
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

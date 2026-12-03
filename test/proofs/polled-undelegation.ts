import {
  bindLinearSessionTask,
  ensureLinearSession,
  getWorkItem,
  recordLinearInstallation,
} from "../../src/db";
import { intakeDelegatedIssue } from "../../src/intake";
import {
  checkRedelegation,
  createFakeLinearIssueLifecycle,
  createFakeTracker,
  REDELEGATION_CHECK_DELAY_MS,
  createInboxStore,
  parsePolledUndelegation,
  startCatchUpPoller,
} from "../../src/linear";
import { stopUndelegatedIssue } from "../../src/loop";
import { tempStore } from "../pglite";
import type { Proof } from "./harness";

const scope = { organizationId: "org", oauthClientId: "client", appUserId: "app" };

export default {
  covers: [
    "src/linear/poller.ts",
    "src/linear/catchup.ts",
    "src/linear/administration.ts",
    "src/linear/redelegation.ts",
  ],
  summary:
    "The catch-up poll cancels an undelegated task. Delegating again starts a fresh session without a mention.",
  agent: () => [],
  async run(proof) {
    const { db, close } = await tempStore();
    const tracker = createFakeTracker([
      {
        linearIssueId: "issue",
        identifier: "ACME-1",
        title: "Task",
        description: null,
        subIssues: [],
      },
    ]);
    const task = await intakeDelegatedIssue(db, tracker, { linearIssueId: "issue" });
    if (!task.ok) throw new Error("Unexpected issue cycle");
    await recordLinearInstallation(db, {
      ...scope,
      sessionId: "session",
      teamId: "team",
      observedAtMs: 1,
    });
    await bindLinearSessionTask(db, "session", task.delegation.id, { actorId: "human" });
    const itemId = task.items[0]!.id;
    let delegated = true;
    const store = createInboxStore(db);
    const poller = startCatchUpPoller({
      source: {
        poll: async () => ({
          sessions: [],
          issues: [
            {
              id: "issue",
              identifier: "ACME-1",
              updatedAtMs: Date.now() + 1_000,
              labeled: false,
              delegated,
              undelegated: !delegated,
              closed: null,
            },
          ],
          comments: [],
          activities: [],
          budget: null,
          caughtUp: true,
          queried: true,
        }),
      },
      store,
      db,
      onEvent: async (event) => {
        const undelegation = parsePolledUndelegation(event, scope.appUserId, scope.organizationId);
        if (undelegation) await stopUndelegatedIssue(db, undelegation, { notify: () => {} });
        return false;
      },
      timer: false,
    });
    try {
      await poller.pollNow();
      const kept = (await getWorkItem(db, itemId))?.state;
      proof.expect("a delegated issue keeps its queued task", kept === "queued", kept);
      delegated = false;
      await poller.pollNow();
      const state = (await getWorkItem(db, itemId))?.state;
      proof.expect(
        "the poll stops the task once Paws is no longer the delegate",
        state === "cancelled",
        state,
      );
      const linear = createFakeLinearIssueLifecycle({
        id: "issue",
        teamId: "team",
        assigneeId: "human",
        delegateId: scope.appUserId,
        stateType: "started",
      });
      const delegatedAtMs = Date.now();
      const dueAt = delegatedAtMs + REDELEGATION_CHECK_DELAY_MS;
      await store.setCursor("delegated:issue", delegatedAtMs);
      const started = await checkRedelegation(
        {
          db,
          store,
          appUserId: scope.appUserId,
          inspect: linear.inspect,
          onEvent: () => false,
          startSession: async (issueId) => {
            const sessionId = "fresh";
            await ensureLinearSession(db, { issueId, sessionId, now: dueAt });
            const result = await intakeDelegatedIssue(db, tracker, {
              linearIssueId: issueId,
              taskKey: `session:${sessionId}`,
              sessionId,
              now: dueAt,
            });
            const item =
              result.ok && result.items[0] && (await getWorkItem(db, result.items[0].id));
            proof.expect(
              "a fresh session has a queued item",
              !!item && item.sessionKey === sessionId && item.state === "queued",
            );
            return { id: sessionId, url: null };
          },
        },
        { issueId: "issue", delegatedAtMs },
      );
      proof.expect("re-delegation starts a session", started);
    } finally {
      await poller.stop();
      await close();
    }
  },
} satisfies Proof;

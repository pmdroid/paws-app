import {
  getWorkItemSteps,
  itemFiledIssuesSteps,
  listWorkItems,
  sessionActivitySteps,
} from "../../src/db";
import { SESSION_MESSAGE_PATH, handleSessionMessage } from "../../src/session-controls";
import { saveAndStartWorkSteps } from "../../src/work-start";
import { ADMIN, seedStandaloneWorkspace, WORKSPACE } from "./fixtures/standalone-workspace";
import type { Proof } from "./harness";

const ANSWER = "The shelf count is ready.";
const FOLLOW_UP = "Also add the tests.";

export default {
  covers: [
    "src/session-controls/**",
    "src/work-start/**",
    "src/db/work-start.ts",
    "src/db/item-filed-issues.ts",
    "test/proofs/fixtures/standalone-workspace.ts",
  ],
  summary:
    "Start fresh on a finished work item with no issue starts a new Paws work item once, with a fresh key, branch and session, linked to the earlier work and keeping the earlier session and its response.",
  linearTaskModes: true,
  agent(input) {
    if (input.purpose !== "answer") return [];
    return [
      {
        type: "update",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: ANSWER } },
      },
    ];
  },
  async run(proof) {
    await seedStandaloneWorkspace(proof);
    const started = await proof.store.transaction((q) =>
      saveAndStartWorkSteps(q, {
        actor: { workspaceId: WORKSPACE, userId: ADMIN },
        idempotencyKey: "native-work-fresh-origin",
        title: "Explain the retry policy",
        brief: "How often does Paws retry a failed check?",
        mode: "answer",
      }),
    );
    proof.expect("the earlier native work starts", started.ok, started);
    if (!started.ok) return;
    const originId = started.item.id;
    await proof.dispatch();
    const stateOf = async (itemId: string) =>
      (await proof.store.run((q) => getWorkItemSteps(q, itemId)))?.state ?? null;
    await proof.waitFor(
      "the earlier work finishes",
      async () => (await stateOf(originId)) === "completed",
      60_000,
    );
    const origin = (await proof.store.run((q) => getWorkItemSteps(q, originId)))!;
    proof.expect("the earlier work completed", origin.state === "completed", origin.state);
    const originSession = await proof.store.run((q) =>
      sessionActivitySteps(q, { itemId: originId, sessionIds: [origin.sessionId] }),
    );
    proof.expect(
      "the earlier session kept its response",
      originSession.some((entry) => entry.kind === "response" && entry.body.includes(ANSWER)),
      originSession,
    );

    let sent = 0;
    const response = await handleSessionMessage(
      new Request(`https://paws.example${SESSION_MESSAGE_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          itemId: originId,
          message: FOLLOW_UP,
          requestId: "proof-fresh-native",
          startFresh: true,
        }),
      }),
      {
        store: proof.store,
        principal: { workspaceId: WORKSPACE, userId: ADMIN },
        sessionIds: [],
        send: async () => {
          sent += 1;
          return "rejected";
        },
      },
    );
    proof.expect("Start fresh is accepted on the finished native work", response?.status === 200, {
      status: response?.status,
      body:
        response &&
        (await response
          .clone()
          .json()
          .catch(() => null)),
    });
    proof.expect("Start fresh does not use the Linear message path", sent === 0, sent);

    const itemsAfter = await listWorkItems(proof.store);
    proof.expect("one new work item was saved", itemsAfter.length === 2, itemsAfter.length);
    const fresh = itemsAfter.find((item) => item.id !== originId);
    if (!fresh) return;
    proof.expect(
      "the new work has its own key and fresh branch",
      fresh.key !== origin.key &&
        fresh.branchName === `paws/${fresh.key.toLowerCase()}` &&
        fresh.continuesItemId === null &&
        fresh.linkedPull === null,
      { originKey: origin.key, freshKey: fresh.key, branch: fresh.branchName },
    );
    const link = await proof.store.run((q) => itemFiledIssuesSteps(q, originId));
    proof.expect(
      "the new session is linked to the earlier work",
      link.some((row) => row.sourceKind === "item" && row.sourceRef === fresh.id && row.started),
      link,
    );

    await proof.dispatch();
    await proof.waitFor(
      "the fresh work finishes",
      async () => (await stateOf(fresh.id)) === "completed",
      60_000,
    );
    const freshItem = (await proof.store.run((q) => getWorkItemSteps(q, fresh.id)))!;
    proof.expect("the fresh work completed", freshItem.state === "completed", freshItem.state);
    const freshLaunch = proof.launches.find((launch) => launch.prompt.includes(FOLLOW_UP));
    proof.expect(
      "the fresh turn gets the follow-up instructions and original brief",
      freshLaunch !== undefined &&
        freshLaunch.prompt.includes(FOLLOW_UP) &&
        freshLaunch.prompt.includes("How often does Paws retry a failed check?"),
      freshLaunch?.prompt.slice(0, 500),
    );
    const freshSession = await proof.store.run((q) =>
      sessionActivitySteps(q, { itemId: fresh.id, sessionIds: [freshItem.sessionId] }),
    );
    proof.expect(
      "the fresh session starts without the earlier response",
      freshItem.sessionId !== origin.sessionId &&
        freshSession.some((entry) => entry.kind === "response") &&
        !freshSession.some((entry) => entry.itemId === originId),
      { originSession: origin.sessionId, freshSession: freshItem.sessionId },
    );

    const late = await handleSessionMessage(
      new Request(`https://paws.example${SESSION_MESSAGE_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          itemId: originId,
          message: "Start over again.",
          requestId: "proof-fresh-native-late",
          startFresh: true,
        }),
      }),
      {
        store: proof.store,
        principal: { workspaceId: WORKSPACE, userId: ADMIN },
        sessionIds: [],
        send: async () => "rejected",
      },
    );
    proof.expect(
      "the superseded target refuses another fresh start",
      late?.status === 409 && (await listWorkItems(proof.store)).length === 2,
      late?.status,
    );
    proof.expect("no pull request opened", proof.github.opened.length === 0, proof.github.opened);
    await proof.flushLinear();
    proof.expect(
      "nothing was posted to Linear",
      proof.linear.progress.length === 0 && proof.linear.questions.length === 0,
      { progress: proof.linear.progress, questions: proof.linear.questions },
    );
  },
} satisfies Proof;

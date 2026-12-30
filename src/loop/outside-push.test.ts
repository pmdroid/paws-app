import { expect, test } from "bun:test";
import {
  applyWorkItemEvent,
  beginImplementRun,
  getItemCandidate,
  getLinkAsk,
  getWorkItem,
  listJobs,
  listWaitsSteps,
  saveCheckpoint,
  bindWorkItemRepository,
  insertQueuedItem,
  listOutbox,
  recordItemCandidate,
} from "../db";
import { findOpenQuestion } from "../questions";
import { JOB_KIND } from "../core";
import { askRiskApproval } from "./risk-approval";
import { tempStore } from "../../test/pglite";
import { acceptGitHubDelivery } from "./merge-jobs";
import { outsidePushDelivery } from "./outside-push";
import type { PullCommentFilter } from "./pull-comments";

const filter: PullCommentFilter = {
  appId: async () => "1",
  appLogin: () => "paws-app[bot]",
  ignoredComments: () => ({ bots: [], markers: [] }),
};

async function setup(running: boolean) {
  const store = await tempStore();
  await insertQueuedItem(store.db, { id: "eng-1", sessionKey: "ses-1", now: 1_000 });
  await bindWorkItemRepository(store.db, "eng-1", {
    owner: "acme",
    repo: "one",
    remoteUrl: "https://github.com/acme/one.git",
  });
  await recordItemCandidate(store.db, {
    itemId: "eng-1",
    sha: "paws-head",
    branch: "paws/eng-1",
    recordedAt: 1_000,
  });
  if (running) await beginImplementRun(store.db, "eng-1", 1_000);
  return store;
}

function delivery(
  id: string,
  head: string,
  sender: { login: string; type: string } = { login: "octo", type: "User" },
  action = "synchronize",
  headRepo: { id?: number | string } | null = { id: 1 },
) {
  return {
    deliveryId: id,
    event: "pull_request",
    payload: JSON.stringify({
      action,
      sender,
      repository: { id: 1, name: "one", full_name: "acme/one", owner: { login: "acme" } },
      pull_request: {
        head: { ref: "paws/eng-1", sha: head, repo: headRepo },
      },
    }),
  };
}

test.each([
  ["null head repository", null],
  ["missing head repository ID", {}],
  ["string head repository ID", { id: "1" }],
  ["different head repository ID", { id: 2 }],
] as const)("outside-push delivery refuses a %s", (_label, headRepo) => {
  const { event, payload } = delivery("d-1", "their-head", undefined, undefined, headRepo);
  expect(outsidePushDelivery(event, JSON.parse(payload))).toBeNull();
});

async function thoughts(store: Awaited<ReturnType<typeof setup>>) {
  return (await listOutbox(store.db, "ses-1")).filter((row) =>
    row.idempotencyKey.startsWith("outside-push:"),
  );
}

test("an outside push posts one thought and one follow-up to a running item, also after redelivery", async () => {
  const store = await setup(true);
  const followUps: [string, string][] = [];
  const followUp = (itemId: string, body: string) => {
    followUps.push([itemId, body]);
    return true;
  };
  try {
    await acceptGitHubDelivery(store.db, delivery("d-1", "their-head"), 2_000, filter, followUp);
    await acceptGitHubDelivery(store.db, delivery("d-1", "their-head"), 2_100, filter, followUp);
    await acceptGitHubDelivery(store.db, delivery("d-2", "their-head"), 2_200, filter, followUp);
    const rows = await thoughts(store);
    expect(rows.map((row) => row.idempotencyKey)).toEqual(["outside-push:eng-1:their-head"]);
    expect(rows[0]!.payload).toMatchObject({
      sessionId: "ses-1",
      kind: "thought",
      body: "octo pushed to paws/eng-1; Paws keeps these commits.",
    });
    expect(followUps).toEqual([
      [
        "eng-1",
        "octo pushed commits to paws/eng-1 while you work. Before you commit again, run git pull --rebase origin paws/eng-1 and keep their changes.",
      ],
    ]);
  } finally {
    await store.close();
  }
});

test("an outside push to an item that is not running posts only the thought", async () => {
  const store = await setup(false);
  const followUps: string[] = [];
  try {
    await acceptGitHubDelivery(store.db, delivery("d-1", "their-head"), 2_000, filter, (id) => {
      followUps.push(id);
      return true;
    });
    expect(await thoughts(store)).toHaveLength(1);
    expect(followUps).toEqual([]);
  } finally {
    await store.close();
  }
});

test("the candidate head, the Paws app's own push and other actions are not outside pushes", async () => {
  const store = await setup(true);
  const followUps: string[] = [];
  const followUp = (id: string) => {
    followUps.push(id);
    return true;
  };
  try {
    await acceptGitHubDelivery(store.db, delivery("d-1", "paws-head"), 2_000, filter, followUp);
    await acceptGitHubDelivery(
      store.db,
      delivery("d-2", "app-head", { login: "paws-app[bot]", type: "Bot" }),
      2_000,
      filter,
      followUp,
    );
    await acceptGitHubDelivery(
      store.db,
      delivery("d-3", "other-head", undefined, "opened"),
      2_000,
      filter,
      followUp,
    );
    expect(await thoughts(store)).toEqual([]);
    expect(followUps).toEqual([]);
  } finally {
    await store.close();
  }
});

test("a person moving the head closes approval and checks their commit before asking again", async () => {
  const { db, close } = await setup(true);
  try {
    const itemId = "eng-1";
    const old = "a".repeat(40);
    const head = "b".repeat(40);
    await recordItemCandidate(db, { itemId, sha: old, branch: "paws/eng-1", recordedAt: 1001 });
    await applyWorkItemEvent(db, itemId, "turn_ended");
    await saveCheckpoint(db, itemId, { phase: "merge_queue", baseSha: "base", wipCommit: old });
    const acceptAndAsk = async (now: number) => {
      const item = await applyWorkItemEvent(db, itemId, "closeout_accepted");
      const candidate = (await getItemCandidate(db, itemId))!;
      expect(
        await askRiskApproval(db, {
          item,
          head: candidate.sha,
          publicUrl: "https://paws.example",
          now,
        }),
      ).toBe("asked");
      return (await findOpenQuestion(db, item.sessionId))!;
    };
    const first = await acceptAndAsk(2000);
    const push = (id: string, sender?: { login: string; type: string }) =>
      acceptGitHubDelivery(db, delivery(id, head, sender), 3000, filter);
    await push("bot", { login: "paws-app[bot]", type: "Bot" });
    expect((await findOpenQuestion(db, first.sessionId))?.id).toBe(first.id);
    await push("other");
    await push("other");
    expect(await getLinkAsk(db, first.id)).toMatchObject({
      closedReason: "head_moved",
      decision: null,
    });
    expect(await findOpenQuestion(db, first.sessionId)).toBeNull();
    expect(await db.run((q) => listWaitsSteps(q, [itemId]))).toEqual([]);
    expect(await getWorkItem(db, itemId)).toMatchObject({
      state: "verifying",
      checkpoint: { phase: "verifying", wipCommit: head },
    });
    expect((await listJobs(db)).filter((job) => job.queue === JOB_KIND.reverify)).toMatchObject([
      {
        status: "pending",
        payload: { itemId, runId: first.runId, recheckHead: true, failClosed: true },
      },
    ]);
    expect(
      (await listOutbox(db)).filter((row) => row.idempotencyKey === `link-ask-moved:${first.id}`),
    ).toHaveLength(1);
    const next = await acceptAndAsk(4000);
    expect(next.body).toContain(head.slice(0, 7));
    expect((await getLinkAsk(db, next.id))?.headCommit).toBe(head);
    await push("repeat");
    expect((await findOpenQuestion(db, next.sessionId))?.id).toBe(next.id);
  } finally {
    await close();
  }
});

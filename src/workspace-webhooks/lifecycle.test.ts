import { expect, test } from "bun:test";
import { createHmac, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { tempStore } from "../../test/pglite";
import {
  applyWorkItemEvent,
  completeMergedItemSteps,
  enqueueWorkspaceWebhookSteps,
  listOutbox,
  recordConfirmedRemoteMergeSteps,
  recordItemPullRequest,
} from "../db";
import { manageWorkspaceWebhooks } from "./admin";
import { workspaceWebhookDeliverer } from "./delivery";

const ORIGIN = "https://paws.example.com";
/** The item fields every event carries, as sent: the page link is a full address. */
const itemFields = (entry: { id: string; key: string }) => ({
  item_id: entry.id,
  item_key: entry.key,
  item_url: `${ORIGIN}/dashboard/issues/${entry.id}`,
});

test("admin challenge enables only scoped, minimal delivery and rotation fences existing jobs", async () => {
  const { db, close } = await tempStore();
  const secretsDir = mkdtempSync(join(tmpdir(), "paws-webhooks-"));
  const workspaceId = randomUUID();
  const otherWorkspaceId = randomUUID();
  const project = "11111111-1111-4111-8111-111111111111";
  const issue = "22222222-2222-4222-8222-222222222222";
  const head = "a".repeat(40);
  try {
    await db.transaction(function* (q) {
      const { workspace, linearProjectTeam, linearSession, workItem, question } = q.t;
      yield* q.exec(
        q.orm
          .insert(workspace)
          .values({ id: workspaceId, linearOrganizationId: "o1", name: "w1", createdAt: 0 }),
      );
      yield* q.exec(
        q.orm
          .insert(linearProjectTeam)
          .values({ workspaceId, projectId: project, teamId: "t1", seenAt: 1 }),
      );
      yield* q.exec(
        q.orm.insert(linearSession).values({
          sessionId: "s1",
          issueId: issue,
          organizationId: "o1",
          teamId: "t1",
          createdAt: 1,
        }),
      );
      yield* q.exec(
        q.orm.insert(workItem).values({
          id: "i1",
          delegationId: "d1",
          sessionKey: "s1",
          title: "Private title",
          linearIdentifier: "EX-1",
          linearIssueId: issue,
          linearProjectId: project,
          linearProjectName: "Example",
          state: "merge_queue",
          branchName: "paws/ex-1",
          position: 0,
          createdAt: 1,
          acceptedHead: head,
        }),
      );
      yield* q.exec(
        q.orm.insert(question).values({
          id: "q1",
          itemId: "i1",
          sessionId: "s1",
          body: "Private question",
          status: "open",
          createdAt: 1,
        }),
      );
    });
    let secret: string;
    let receiveChallenge = false;
    const received: { body: string; headers: Headers }[] = [];
    const transport = {
      resolve: async () => [{ address: "8.8.8.8", family: 4 }],
      post: (async (_url: string | URL, init?: RequestInit) => {
        const body = String(init?.body);
        const headers = new Headers(init?.headers);
        expect(headers.get("paws-webhook-signature")).toBe(
          "v1=" +
            createHmac("sha256", secret)
              .update(
                `${headers.get("paws-webhook-timestamp")}.${headers.get("paws-webhook-id")}.${body}`,
              )
              .digest("hex"),
        );
        received.push({ body, headers });
        const challenge = headers.get("paws-webhook-challenge");
        return new Response(null, {
          status: 204,
          ...(challenge && receiveChallenge
            ? { headers: { "paws-webhook-challenge": challenge } }
            : {}),
        });
      }) as typeof fetch,
    };
    const principal = {
      workspaceId,
      role: "admin" as const,
      userId: "u1",
      authenticatedAt: 0,
      teamIds: [],
    };
    const call = (method: string, path = "", body?: unknown, as = principal) =>
      manageWorkspaceWebhooks(
        new Request(`https://paws.example/api/settings/webhooks${path}`, {
          method,
          ...(body === undefined
            ? {}
            : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
        }),
        { store: db, principal: as, secretsDir, transport },
      );
    const input = {
      url: "https://hook.example.com/paws",
      projectId: project,
      events: ["question.opened", "pull_request.ready"],
    };
    expect(
      (await call("POST", "", input, { ...principal, workspaceId: otherWorkspaceId })).status,
    ).toBe(400);
    const created = await call("POST", "", input);
    expect(created.status).toBe(201);
    expect(created.headers.get("cache-control")).toBe("no-store");
    const result = (await created.json()) as { secret: string; subscription: { id: string } };
    secret = result.secret;
    const id = String(result.subscription.id);
    const path = "/" + id;
    expect((await call("POST", path + "/enable")).status).toBe(422);
    expect((await call("POST", path + "/test")).status).toBe(422);
    receiveChallenge = true;
    expect((await call("POST", path + "/test")).status).toBe(200);
    const testEvent = received.at(-1)!;
    expect(testEvent.headers.get("paws-webhook-subscription")).toBe(id);
    expect(JSON.parse(testEvent.body)).toEqual({
      version: 1,
      id: testEvent.headers.get("paws-webhook-id"),
      type: "webhook.test",
    });
    expect((await call("POST", path + "/enable")).status).toBe(200);
    const listed = await (await call("GET")).text();
    expect(listed).not.toContain(secret);
    expect(listed).not.toContain("encryptedSecret");
    expect(
      (await call("GET", path, undefined, { ...principal, workspaceId: otherWorkspaceId })).status,
    ).toBe(404);
    const queue = () =>
      db.transaction(function* (q) {
        yield* enqueueWorkspaceWebhookSteps(q, {
          type: "question.opened",
          itemId: "i1",
          questionId: "q1",
          now: 2,
        });
        yield* enqueueWorkspaceWebhookSteps(q, {
          type: "pull_request.ready",
          itemId: "i1",
          url: "https://github.com/example/demo/pull/2",
          pullNumber: 2,
          head,
          now: 3,
        });
        yield* enqueueWorkspaceWebhookSteps(q, {
          type: "pull_request.ready",
          itemId: "i1",
          url: "https://github.com/example/demo/pull/2",
          pullNumber: 2,
          head: "b".repeat(40),
          now: 3,
        });
      });
    await queue();
    await queue();
    const rows = await listOutbox(db);
    expect(rows).toHaveLength(2);
    const deliver = workspaceWebhookDeliverer({ store: db, secretsDir, origin: ORIGIN, transport });
    const context = { signal: new AbortController().signal, isCurrent: async () => true };
    for (const row of rows) await deliver(row, context);
    expect(received.map((entry) => entry.body).join()).not.toContain("Private");
    expect(JSON.parse(received.at(-2)!.body)).toMatchObject({
      type: "question.opened",
      project_id: project,
      data: { issue_id: issue, issue_key: "EX-1", question_id: "q1" },
    });
    expect(JSON.parse(received.at(-1)!.body)).toMatchObject({
      type: "pull_request.ready",
      data: { head, pull_number: 2, url: "https://github.com/example/demo/pull/2" },
    });
    await db.run((q) =>
      q.exec(q.orm.update(q.t.question).set({ cancelledAt: 5 }).where(eq(q.t.question.id, "q1"))),
    );
    await expect(deliver(rows[0]!, context)).rejects.toThrow("no longer current");
    expect((await call("POST", path + "/rotate")).status).toBe(200);
    await expect(deliver(rows[1]!, context)).rejects.toThrow("no longer current");
    expect(received).toHaveLength(4);
  } finally {
    await close();
    rmSync(secretsDir, { recursive: true, force: true });
  }
});

const PROJECT = "11111111-1111-4111-8111-111111111111";
const OTHER_PROJECT = "33333333-3333-4333-8333-333333333333";
const issueId = (n: number) => `22222222-2222-4222-8222-${String(n).padStart(12, "0")}`;
const context = { signal: new AbortController().signal, isCurrent: async () => true };

/**
 * One workspace with a mapped project, a second project it has not mapped and an issue with no
 * project, plus a second workspace. `subscribe` creates, tests and enables a subscription.
 */
async function fixture() {
  const { db, close } = await tempStore();
  const secretsDir = mkdtempSync(join(tmpdir(), "paws-webhooks-"));
  const workspaceId = randomUUID();
  const otherWorkspaceId = randomUUID();
  await db.transaction(function* (q) {
    const { workspace, linearProjectTeam } = q.t;
    yield* q.exec(
      q.orm.insert(workspace).values([
        { id: workspaceId, linearOrganizationId: "o1", name: "w1", createdAt: 0 },
        { id: otherWorkspaceId, linearOrganizationId: "o2", name: "w2", createdAt: 0 },
      ]),
    );
    yield* q.exec(
      q.orm
        .insert(linearProjectTeam)
        .values({ workspaceId, projectId: PROJECT, teamId: "t1", seenAt: 1 }),
    );
  });
  let count = 0;
  const item = async (options: {
    project?: string | null;
    organization?: string;
    state?: string;
    acceptedHead?: string;
  }) => {
    const n = ++count;
    const id = `i${n}`;
    await db.transaction(function* (q) {
      const { linearSession, workItem, question } = q.t;
      yield* q.exec(
        q.orm.insert(linearSession).values({
          sessionId: `s${n}`,
          issueId: issueId(n),
          organizationId: options.organization ?? "o1",
          teamId: "t1",
          createdAt: 1,
        }),
      );
      yield* q.exec(
        q.orm.insert(workItem).values({
          id,
          delegationId: `d${n}`,
          sessionKey: `s${n}`,
          title: "Private title",
          linearIdentifier: `EX-${n}`,
          linearIssueId: issueId(n),
          linearProjectId: options.project === undefined ? PROJECT : options.project,
          linearProjectName: options.project === null ? null : "Example",
          state: options.state ?? "running",
          branchName: `paws/ex-${n}`,
          position: n,
          createdAt: 1,
          ...(options.acceptedHead ? { acceptedHead: options.acceptedHead } : {}),
        }),
      );
      yield* q.exec(
        q.orm.insert(question).values({
          id: `q${n}`,
          itemId: id,
          sessionId: `s${n}`,
          body: "Private question",
          status: "open",
          createdAt: 1,
        }),
      );
    });
    return { id, issue: issueId(n), key: `EX-${n}`, question: `q${n}` };
  };
  const secrets = new Map<string, string>();
  const received: { subscription: string; body: string }[] = [];
  const transport = {
    resolve: async () => [{ address: "8.8.8.8", family: 4 }],
    post: (async (_url: string | URL, init?: RequestInit) => {
      const body = String(init?.body);
      const headers = new Headers(init?.headers);
      const subscription = headers.get("paws-webhook-subscription")!;
      expect(headers.get("paws-webhook-signature")).toBe(
        "v1=" +
          createHmac("sha256", secrets.get(subscription)!)
            .update(
              `${headers.get("paws-webhook-timestamp")}.${headers.get("paws-webhook-id")}.${body}`,
            )
            .digest("hex"),
      );
      const challenge = headers.get("paws-webhook-challenge");
      if (!challenge) received.push({ subscription, body });
      return new Response(null, {
        status: 204,
        ...(challenge ? { headers: { "paws-webhook-challenge": challenge } } : {}),
      });
    }) as typeof fetch,
  };
  const call = (method: string, path = "", body?: unknown, workspace = workspaceId) =>
    manageWorkspaceWebhooks(
      new Request(`https://paws.example/api/settings/webhooks${path}`, {
        method,
        ...(body === undefined
          ? {}
          : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
      }),
      {
        store: db,
        principal: {
          workspaceId: workspace,
          role: "admin" as const,
          userId: "u1",
          authenticatedAt: 0,
          teamIds: [],
        },
        secretsDir,
        transport,
      },
    );
  const subscribe = async (input: Record<string, unknown>) => {
    const created = await call("POST", "", { url: "https://hook.example.com/paws", ...input });
    expect(created.status).toBe(201);
    const result = (await created.json()) as {
      secret: string;
      subscription: { id: string; projectId: string | null };
    };
    secrets.set(result.subscription.id, result.secret);
    // The fake transport reads the secret by subscription ID, which a test request also carries.
    expect((await call("POST", `/${result.subscription.id}/test`)).status).toBe(200);
    expect((await call("POST", `/${result.subscription.id}/enable`)).status).toBe(200);
    return result.subscription;
  };
  const deliver = workspaceWebhookDeliverer({ store: db, secretsDir, origin: ORIGIN, transport });
  /** Delivers every queued webhook row once and returns the parsed events by subscription. */
  const flush = async () => {
    received.length = 0;
    const dropped: string[] = [];
    for (const row of await listOutbox(db)) {
      if (row.target !== "webhook" || row.status !== "pending") continue;
      try {
        await deliver(row, context);
      } catch (error) {
        dropped.push(String(error));
      }
      await db.run((q) =>
        q.exec(q.orm.update(q.t.outbox).set({ status: "sent" }).where(eq(q.t.outbox.id, row.id))),
      );
    }
    return {
      dropped,
      events: received.map((entry) => ({
        subscription: entry.subscription,
        event: JSON.parse(entry.body) as Record<string, unknown> & {
          type: string;
          data: Record<string, unknown>;
        },
      })),
    };
  };
  return {
    db,
    workspaceId,
    otherWorkspaceId,
    item,
    call,
    subscribe,
    flush,
    deliver: (row: Parameters<typeof deliver>[0]) => deliver(row, context),
    received,
    close: async () => {
      await close();
      rmSync(secretsDir, { recursive: true, force: true });
    },
  };
}

test("a subscription with no project covers the whole workspace and a project one keeps its scope", async () => {
  const f = await fixture();
  try {
    const events = ["question.opened"];
    const create = async (input: Record<string, unknown>) =>
      (await f.call("POST", "", { url: "https://hook.example.com/paws", events, ...input })).status;
    expect(await create({})).toBe(201);
    expect(await create({ projectId: OTHER_PROJECT })).toBe(400);
    expect(await create({ projectId: null, extra: true })).toBe(400);
    const scoped = await f.subscribe({ projectId: PROJECT, events });
    const wide = await f.subscribe({ projectId: null, events });
    expect(wide.projectId).toBeNull();
    const listed = (await (await f.call("GET")).json()) as {
      subscriptions: { id: string; projectId: string | null }[];
    };
    expect(listed.subscriptions.find((entry) => entry.id === wide.id)?.projectId).toBeNull();
    expect(listed.subscriptions.find((entry) => entry.id === scoped.id)?.projectId).toBe(PROJECT);

    const mapped = await f.item({});
    const unmapped = await f.item({ project: OTHER_PROJECT });
    const bare = await f.item({ project: null });
    const foreign = await f.item({ organization: "o2" });
    await f.db.transaction(function* (q) {
      for (const entry of [mapped, unmapped, bare, foreign])
        yield* enqueueWorkspaceWebhookSteps(q, {
          type: "question.opened",
          itemId: entry.id,
          questionId: entry.question,
          now: 2,
        });
    });
    const { events: sent, dropped } = await f.flush();
    expect(dropped).toEqual([]);
    const got = (subscription: string) =>
      sent
        .filter((entry) => entry.subscription === subscription)
        .map((entry) => entry.event.data.issue_key);
    // The other workspace's issue reaches neither subscription.
    expect(got(scoped.id)).toEqual([mapped.key]);
    expect(got(wide.id)).toEqual([mapped.key, unmapped.key, bare.key]);
    const [toScoped, toWide] = [scoped.id, wide.id].map(
      (id) =>
        sent.find(
          (entry) => entry.subscription === id && entry.event.data.issue_key === mapped.key,
        )!.event,
    );
    // An issue with a project keeps today's payload and names the item, whichever subscription
    // receives it.
    expect(toScoped).toEqual({
      version: 1,
      id: expect.stringMatching(/^[0-9a-f]{64}$/),
      type: "question.opened",
      occurred_at: new Date(2).toISOString(),
      workspace_id: f.workspaceId,
      project_id: PROJECT,
      data: {
        ...itemFields(mapped),
        issue_id: mapped.issue,
        issue_key: mapped.key,
        question_id: mapped.question,
        url: `https://linear.app/issue/${mapped.key}`,
        answer_url: `${ORIGIN}/dashboard/questions/${mapped.question}`,
      },
    });
    expect(toWide).toEqual(toScoped);
    expect(
      sent.find((entry) => entry.event.data.issue_key === bare.key)!.event.project_id,
    ).toBeNull();
    expect(
      sent.find((entry) => entry.event.data.issue_key === unmapped.key)!.event.project_id,
    ).toBe(OTHER_PROJECT);

    // Disabling fences a queued delivery for a subscription with no project too.
    const next = await f.item({ project: null });
    await f.db.transaction((q) =>
      enqueueWorkspaceWebhookSteps(q, {
        type: "question.opened",
        itemId: next.id,
        questionId: next.question,
        now: 3,
      }),
    );
    expect((await f.call("POST", `/${wide.id}/disable`)).status).toBe(200);
    const after = await f.flush();
    expect(after.events).toEqual([]);
    expect(after.dropped).toHaveLength(1);
    expect(after.dropped[0]).toContain("no longer current");
  } finally {
    await f.close();
  }
});

test("the added events fire once at their point with only their listed data and drop when stale", async () => {
  const f = await fixture();
  try {
    const added = [
      "question.answered",
      "pull_request.opened",
      "pull_request.merged",
      "item.failed",
      "item.cancelled",
    ];
    const all = await f.subscribe({ events: added });
    const legacy = await f.subscribe({
      projectId: PROJECT,
      events: ["question.opened", "pull_request.ready"],
    });
    const failing = await f.item({});
    const cancelling = await f.item({ state: "queued" });
    const merging = await f.item({ state: "merge_queue", acceptedHead: "a".repeat(40) });
    const publishing = await f.item({});
    const answering = await f.item({ state: "awaiting_input" });
    const sha = "c".repeat(40);

    await applyWorkItemEvent(f.db, failing.id, "run_failed", { now: 10 });
    await applyWorkItemEvent(f.db, cancelling.id, "cancel", { now: 11 });
    await f.db.transaction(function* (q) {
      yield* recordConfirmedRemoteMergeSteps(q, {
        itemId: merging.id,
        repositoryOwner: "example",
        repositoryName: "demo",
        pullNumber: 7,
        pullUrl: null,
        mergeSha: sha,
        confirmedAt: 12,
      });
      expect(yield* completeMergedItemSteps(q, { itemId: merging.id, now: 12 })).not.toBeNull();
    });
    const publish = () =>
      recordItemPullRequest(f.db, {
        itemId: publishing.id,
        pullNumber: 9,
        pullUrl: "https://github.com/example/demo/pull/9",
        openedAt: 13,
      });
    await publish();
    await publish();
    await f.db.transaction(function* (q) {
      yield* q.exec(
        q.orm
          .update(q.t.question)
          .set({ status: "answered", answer: "Private answer", answeredAt: 14 })
          .where(eq(q.t.question.id, answering.question)),
      );
      for (let i = 0; i < 2; i++)
        yield* enqueueWorkspaceWebhookSteps(q, {
          type: "question.answered",
          itemId: answering.id,
          questionId: answering.question,
          now: 14,
        });
    });

    const { events: sent, dropped } = await f.flush();
    expect(dropped).toEqual([]);
    // A subscription that selected only the two original events receives nothing new.
    expect(sent.filter((entry) => entry.subscription === legacy.id)).toEqual([]);
    const linear = (key: string) => `https://linear.app/issue/${key}`;
    const data = (type: string) => sent.filter((entry) => entry.event.type === type);
    expect(sent).toHaveLength(5);
    expect(sent.every((entry) => entry.subscription === all.id)).toBe(true);
    expect(data("item.failed").map((entry) => entry.event.data)).toEqual([
      {
        ...itemFields(failing),
        issue_id: failing.issue,
        issue_key: failing.key,
        reason: "run_failed",
        url: linear(failing.key),
      },
    ]);
    expect(data("item.cancelled").map((entry) => entry.event.data)).toEqual([
      {
        ...itemFields(cancelling),
        issue_id: cancelling.issue,
        issue_key: cancelling.key,
        url: linear(cancelling.key),
      },
    ]);
    expect(data("pull_request.merged").map((entry) => entry.event.data)).toEqual([
      {
        ...itemFields(merging),
        issue_id: merging.issue,
        issue_key: merging.key,
        pull_number: 7,
        merge_sha: sha,
        url: "https://github.com/example/demo/pull/7",
      },
    ]);
    expect(data("pull_request.opened").map((entry) => entry.event.data)).toEqual([
      {
        ...itemFields(publishing),
        issue_id: publishing.issue,
        issue_key: publishing.key,
        pull_number: 9,
        url: "https://github.com/example/demo/pull/9",
      },
    ]);
    expect(data("question.answered").map((entry) => entry.event.data)).toEqual([
      {
        ...itemFields(answering),
        issue_id: answering.issue,
        issue_key: answering.key,
        question_id: answering.question,
        url: linear(answering.key),
      },
    ]);
    expect(JSON.stringify(sent)).not.toContain("Private");

    // A failed item that was restarted before delivery no longer sends its failure.
    const restarted = await f.item({});
    await applyWorkItemEvent(f.db, restarted.id, "run_failed", { now: 20 });
    await f.db.run((q) =>
      q.exec(
        q.orm
          .update(q.t.workItem)
          .set({ state: "running" })
          .where(eq(q.t.workItem.id, restarted.id)),
      ),
    );
    // A pull request record replaced by another number no longer sends the first one.
    const replaced = await f.item({});
    await recordItemPullRequest(f.db, {
      itemId: replaced.id,
      pullNumber: 4,
      pullUrl: "https://github.com/example/demo/pull/4",
      openedAt: 21,
    });
    await f.db.run((q) =>
      q.exec(
        q.orm
          .update(q.t.itemPullRequest)
          .set({ pullNumber: 5 })
          .where(eq(q.t.itemPullRequest.itemId, replaced.id)),
      ),
    );
    const stale = await f.flush();
    expect(stale.events).toEqual([]);
    expect(stale.dropped).toHaveLength(2);
  } finally {
    await f.close();
  }
});

/** Points the fixture item's question at another wait. */
const waitAs = (
  f: Awaited<ReturnType<typeof fixture>>,
  questionId: string,
  kind: string,
  reason: string,
) =>
  f.db.run((q) =>
    q.exec(q.orm.update(q.t.question).set({ kind, reason }).where(eq(q.t.question.id, questionId))),
  );

test("a blocked Closeout and spent review rounds announce one waiting event that names the item", async () => {
  const f = await fixture();
  try {
    const all = await f.subscribe({
      projectId: null,
      events: ["question.opened", "question.answered"],
    });
    const help = await f.item({});
    const rounds = await f.item({});
    const bypass = await f.item({});
    const runner = await f.item({});
    await waitAs(f, help.question, "closeout-help", "closeout-help");
    await waitAs(f, rounds.question, "link", "link:rounds");
    await waitAs(f, bypass.question, "link", "link:bypass");
    await waitAs(f, runner.question, "runner-wait", "runner-wait");
    // The same wait queued twice, as a retried step does, is one event.
    for (let attempt = 0; attempt < 2; attempt++)
      await f.db.transaction(function* (q) {
        for (const entry of [help, rounds, bypass, runner])
          yield* enqueueWorkspaceWebhookSteps(q, {
            type: "question.opened",
            itemId: entry.id,
            questionId: entry.question,
            now: 3,
          });
      });
    const rows = (await listOutbox(f.db)).filter((row) => row.target === "webhook");
    expect(rows).toHaveLength(2);
    // A delivery retried after a lost response sends the same event id, so it shows once.
    await f.deliver(rows[0]!);
    await f.deliver(rows[0]!);
    const ids = f.received.map((entry) => (JSON.parse(entry.body) as { id: string }).id);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(1);
    const { events, dropped } = await f.flush();
    expect(dropped).toEqual([]);
    expect(events.every((entry) => entry.subscription === all.id)).toBe(true);
    const sent = Object.fromEntries(
      events.map((entry) => [entry.event.data.item_id as string, entry.event]),
    );
    expect(Object.keys(sent).sort()).toEqual([help.id, rounds.id].sort());
    // The payload names the work item and links to the place to answer it.
    expect({ type: sent[help.id]!.type, data: sent[help.id]!.data }).toMatchSnapshot();
    expect(sent[rounds.id]!.data).toMatchObject({
      ...itemFields(rounds),
      question_id: rounds.question,
      answer_url: `${ORIGIN}/dashboard/questions/${rounds.question}`,
    });

    // Answered before delivery: the queued opening is dropped, and the answer is its clear.
    const later = await f.item({});
    await waitAs(f, later.question, "closeout-help", "closeout-help");
    await f.db.transaction((q) =>
      enqueueWorkspaceWebhookSteps(q, {
        type: "question.opened",
        itemId: later.id,
        questionId: later.question,
        now: 4,
      }),
    );
    await f.db.transaction(function* (q) {
      yield* q.exec(
        q.orm
          .update(q.t.question)
          .set({ status: "answered", answeredAt: 5 })
          .where(eq(q.t.question.id, later.question)),
      );
      yield* enqueueWorkspaceWebhookSteps(q, {
        type: "question.answered",
        itemId: later.id,
        questionId: later.question,
        now: 5,
      });
    });
    const after = await f.flush();
    expect(after.events.map((entry) => entry.event.type)).toEqual(["question.answered"]);
    expect(after.events[0]!.event.data).toMatchObject(itemFields(later));
    expect(after.events[0]!.event.data.answer_url).toBeUndefined();
    expect(after.dropped).toHaveLength(1);
  } finally {
    await f.close();
  }
});

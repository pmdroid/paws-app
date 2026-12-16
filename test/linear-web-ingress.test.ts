import { createHmac } from "node:crypto";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { asc } from "drizzle-orm";
import { acceptLinearStopSteps, openPawsStore, type Db } from "../src/db";
import {
  createInboxStore,
  createIntakeQueue,
  handleLinearWebhook,
  openLinear,
  POLL_INTERVAL_FAILING_MS,
  startCatchUpPoller,
  type AcceptedLinearEvent,
  type InboxStore,
} from "../src/linear";
import { tempHome } from "./helpers";
import { pgliteServer } from "./pglite";
import { waitFor } from "./wait-for";

const SECRET = "acme-webhook-secret";
const scope = { organizationId: "org", oauthClientId: "client", appUserId: "app" };
const session = { ...scope, id: "acme-session", issue: { id: "acme-issue" } };

function created(now: number): string {
  return JSON.stringify({
    ...scope,
    webhookTimestamp: now,
    type: "AgentSessionEvent",
    action: "created",
    agentSession: session,
  });
}

function stopped(now: number): string {
  return JSON.stringify({
    ...scope,
    webhookTimestamp: now,
    type: "AgentSessionEvent",
    action: "prompted",
    agentSession: session,
    agentActivity: { id: "acme-stop", signal: "stop", content: { type: "prompt", body: "" } },
  });
}

function signed(body: string, deliveryId: string, secret = SECRET): Request {
  return new Request("http://127.0.0.1/webhooks/linear", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "linear-signature": createHmac("sha256", secret).update(body).digest("hex"),
      "linear-delivery": deliveryId,
    },
    body,
  });
}

async function inboxRows(db: Db) {
  return db.run((q) =>
    q.all(
      q.orm
        .select({ key: q.t.inboxEvent.dedupeKey, handled: q.t.inboxEvent.handled })
        .from(q.t.inboxEvent)
        .orderBy(asc(q.t.inboxEvent.dedupeKey)),
    ),
  );
}

async function webReplica(db: Db) {
  return openLinear({
    db,
    store: db,
    consume: false,
    secretsDir: join(tempHome(), "secrets"),
    env: { LINEAR_ACCESS_TOKEN: "fixture-token", LINEAR_CLIENT_ID: "client" },
    followUp: async () => {
      throw new Error("a web replica must not deliver Linear events");
    },
    fetch: async () => {
      throw new Error("a web replica must not call Linear for intake");
    },
  });
}

async function cluster() {
  const server = await pgliteServer();
  const opened = await Promise.all(
    [1, 2].map(() => openPawsStore({ url: server.url, pgliteDir: "" })),
  );
  return {
    web: server.store,
    workers: opened.map((each) => each.store) as [Db, Db],
    async close() {
      await Promise.all(opened.map((each) => each.close()));
      await server.close();
    },
  };
}

test("a web replica records a delegation, and after it stops one of two workers delivers it once", async () => {
  const { web, workers, close } = await cluster();
  const delivered: string[] = [];
  const queues = workers.map((db, n) =>
    createIntakeQueue({
      store: createInboxStore(db),
      owner: `acme-worker-${n}`,
      log: () => {},
      arrive: async () => true,
      deliver: async (event) => {
        delivered.push(`${n} ${event.dedupeKey}`);
      },
    }),
  );
  try {
    const linear = await webReplica(web);
    expect(linear.webhook.onEvent).toBeUndefined();
    expect(linear.webhook.intake).toBeUndefined();
    const now = Date.now();
    const accepted = await handleLinearWebhook(
      signed(created(now), "acme-delivery"),
      SECRET,
      linear.webhook,
    );
    expect({ status: accepted.status, body: await accepted.json() }).toEqual({
      status: 200,
      body: { ok: true, duplicate: false },
    });
    const replayed = await handleLinearWebhook(
      signed(created(now), "acme-delivery"),
      SECRET,
      linear.webhook,
    );
    expect(await replayed.json()).toEqual({ ok: true, duplicate: true });
    await (await linear.start()).stop();
    expect(await inboxRows(web)).toEqual([{ key: "session:acme-session:created", handled: 0 }]);

    for (const queue of queues) queue.wake();
    await waitFor(async () => (await inboxRows(workers[0]))[0]?.handled === 1, {
      what: "a worker to handle the delegation",
    });
    await Promise.all(queues.map((queue) => queue.idle()));
    for (const queue of queues) queue.wake();
    await Promise.all(queues.map((queue) => queue.idle()));
    expect(delivered.map((line) => line.split(" ")[1])).toEqual(["session:acme-session:created"]);
  } finally {
    await Promise.all(queues.map((queue) => queue.stop()));
    await close();
  }
});

test("a web replica rejects an unsigned or stale delivery without recording it", async () => {
  const { web, close } = await cluster();
  try {
    const linear = await webReplica(web);
    const forged = await handleLinearWebhook(
      signed(created(Date.now()), "acme-forged", "another-secret"),
      SECRET,
      linear.webhook,
    );
    const stale = await handleLinearWebhook(
      signed(created(Date.now() - 10 * 60_000), "acme-stale"),
      SECRET,
      linear.webhook,
    );
    expect([forged.status, stale.status]).toEqual([401, 401]);
    expect(await inboxRows(web)).toEqual([]);
  } finally {
    await close();
  }
});

test("a stop a web replica recorded is delivered once by the workers replaying the inbox", async () => {
  const { web, workers, close } = await cluster();
  const delivered: string[] = [];
  const pollers = workers.map((db, n) =>
    startCatchUpPoller({
      source: {
        poll: async () => ({
          sessions: [],
          issues: [],
          comments: [],
          activities: [],
          budget: null,
          caughtUp: true,
          queried: false,
        }),
      },
      store: createInboxStore(db),
      onEvent: async (event: AcceptedLinearEvent) => {
        delivered.push(`${n} ${event.dedupeKey}`);
      },
      timer: false,
    }),
  );
  try {
    const linear = await webReplica(web);
    const response = await handleLinearWebhook(
      signed(stopped(Date.now()), "acme-stop-delivery"),
      SECRET,
      linear.webhook,
    );
    expect(response.status).toBe(200);
    expect(await inboxRows(web)).toEqual([{ key: "activity:acme-stop", handled: 0 }]);
    await Promise.all(pollers.map((poller) => poller.replayUnhandled()));
    await Promise.all(pollers.map((poller) => poller.replayUnhandled()));
    expect({ delivered, rows: await inboxRows(workers[1]) }).toEqual({
      delivered: [expect.stringMatching(/^[01] activity:acme-stop$/)],
      rows: [{ key: "activity:acme-stop", handled: 1 }],
    });
  } finally {
    await Promise.all(pollers.map((poller) => poller.stop()));
    await close();
  }
});

test("two workers replaying the same unhandled stop deliver it once", async () => {
  const { workers, close } = await cluster();
  const stores = workers.map((db) => createInboxStore(db)) as [InboxStore, InboxStore];
  const release = Promise.withResolvers<void>();
  const delivered: number[] = [];
  const pollers = stores.map((store, n) =>
    startCatchUpPoller({
      source: {
        poll: async () => ({
          sessions: [],
          issues: [],
          comments: [],
          activities: [],
          budget: null,
          caughtUp: true,
          queried: false,
        }),
      },
      store,
      onEvent: async () => {
        delivered.push(n);
        await release.promise;
      },
      timer: false,
    }),
  );
  try {
    await stores[0].commit({
      dedupeKey: "activity:acme-stop:stop",
      deliveryId: "acme-stop-delivery",
      source: "webhook",
      action: "prompted",
      sessionId: "acme-session",
      issueId: "acme-issue",
      activityId: "acme-stop",
      body: "",
      signal: "stop",
      updatedAtMs: Date.now(),
      payload: "{}",
    });
    const first = pollers[0]!.replayUnhandled();
    await waitFor(() => delivered.length === 1, { what: "the first worker to start delivering" });
    await pollers[1]!.replayUnhandled();
    release.resolve();
    await first;
    await pollers[1]!.replayUnhandled();
    expect({ delivered, rows: await inboxRows(workers[1]) }).toEqual({
      delivered: [0],
      rows: [{ key: "activity:acme-stop:stop", handled: 1 }],
    });
  } finally {
    release.resolve();
    await Promise.all(pollers.map((poller) => poller.stop()));
    await close();
  }
});

test("a claim that fails once leaves the event for a replay after the backoff instead of stranding it", async () => {
  const { workers, close } = await cluster();
  const inner = createInboxStore(workers[0]);
  let failClaim = true;
  const store: InboxStore = {
    ...inner,
    claim: async (key, claim) => {
      if (failClaim) {
        failClaim = false;
        throw new Error("connection reset");
      }
      return inner.claim(key, claim);
    },
  };
  const delivered: string[] = [];
  let clock = Date.now();
  const poller = startCatchUpPoller({
    source: {
      poll: async () => ({
        sessions: [],
        issues: [],
        comments: [],
        activities: [],
        budget: null,
        caughtUp: true,
        queried: false,
      }),
    },
    store,
    onEvent: async (event: AcceptedLinearEvent) => {
      delivered.push(event.dedupeKey);
    },
    now: () => clock,
    timer: false,
  });
  try {
    await inner.commit({
      dedupeKey: "activity:acme-stop:stop",
      deliveryId: "acme-stop-delivery",
      source: "webhook",
      action: "prompted",
      sessionId: "acme-session",
      issueId: "acme-issue",
      activityId: "acme-stop",
      body: "",
      signal: "stop",
      updatedAtMs: Date.now(),
      payload: "{}",
    });
    await poller.replayUnhandled();
    expect(delivered).toEqual([]);
    await poller.replayUnhandled();
    expect(delivered).toEqual([]);
    clock += POLL_INTERVAL_FAILING_MS;
    await poller.replayUnhandled();
    expect({ delivered, rows: await inboxRows(workers[0]) }).toEqual({
      delivered: ["activity:acme-stop:stop"],
      rows: [{ key: "activity:acme-stop:stop", handled: 1 }],
    });
  } finally {
    await poller.stop();
    await close();
  }
});

function stopPoller(db: Db, delivered: string[], seen: () => boolean, refused = "") {
  return startCatchUpPoller({
    source: {
      poll: async () => ({
        sessions: [],
        issues: [],
        comments: [],
        activities: seen()
          ? [
              {
                id: "acme-stop",
                issueId: "acme-issue",
                sessionId: "acme-session",
                body: "",
                signal: "stop",
                updatedAtMs: Date.now() - 1_000,
              },
            ]
          : [],
        budget: null,
        caughtUp: true,
        queried: true,
      }),
    },
    store: createInboxStore(db),
    onEvent: async (event: AcceptedLinearEvent) => {
      delivered.push(event.dedupeKey);
      if (event.dedupeKey === refused) return false;
      const receipt = JSON.stringify(["activity", event.activityId]);
      await db.transaction((q) => acceptLinearStopSteps(q, event.sessionId!, receipt, Date.now()));
      return true;
    },
    timer: false,
  });
}

for (const order of ["webhook first", "poll first", "poll only", "webhook refused"] as const)
  test(`a stop the web replica and the worker poller both see is delivered once (${order})`, async () => {
    const { web, workers, close } = await cluster();
    const delivered: string[] = [];
    let polled = order === "webhook first";
    const refused = order === "webhook refused" ? "activity:acme-stop" : "";
    const poller = stopPoller(workers[0], delivered, () => polled, refused);
    const webhook = async () => {
      const linear = await webReplica(web);
      const response = await handleLinearWebhook(
        signed(stopped(Date.now()), "acme-stop-delivery"),
        SECRET,
        linear.webhook,
      );
      expect(response.status).toBe(200);
    };
    try {
      if (order === "webhook first" || order === "webhook refused") await webhook();
      polled = true;
      await poller.pollNow();
      if (order === "poll first") await webhook();
      await poller.pollNow();
      await poller.replayUnhandled();
      expect({ delivered, unhandled: await createInboxStore(web).listUnhandled() }).toEqual({
        delivered: {
          "webhook first": ["activity:acme-stop"],
          "poll first": ["activity:acme-stop:stop"],
          "poll only": ["activity:acme-stop:stop"],
          "webhook refused": ["activity:acme-stop", "activity:acme-stop:stop"],
        }[order],
        unhandled: [],
      });
    } finally {
      await poller.stop();
      await close();
    }
  });

test("a webhook stop and the polled copy recorded at once insert only one row to deliver", async () => {
  const { web, workers, close } = await cluster();
  const stop = (source: "webhook" | "poll", dedupeKey: string): AcceptedLinearEvent => ({
    dedupeKey,
    deliveryId: source === "webhook" ? "acme-stop-delivery" : null,
    source,
    action: "prompted",
    sessionId: "acme-session",
    issueId: "acme-issue",
    activityId: "acme-stop",
    body: "",
    signal: "stop",
    updatedAtMs: Date.now(),
    payload: "{}",
  });
  try {
    const committed = await Promise.all([
      createInboxStore(web).commit(stop("webhook", "activity:acme-stop")),
      createInboxStore(workers[0]).commit(stop("poll", "activity:acme-stop:stop")),
    ]);
    expect(committed.filter((each) => each.inserted)).toHaveLength(1);
    expect(await createInboxStore(workers[1]).listUnhandled()).toHaveLength(1);
  } finally {
    await close();
  }
});

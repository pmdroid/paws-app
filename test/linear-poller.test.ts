import { eq } from "drizzle-orm";
import { createHmac } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { intakeDelegatedIssue } from "../src/intake";
import { configureWorkItem, insertQueuedItem, setJournalSink, type Db } from "../src/db";
import { RunnerSlotsBusyError } from "../src/core";
import {
  POLL_INTERVAL_FAILING_MS,
  POLL_INTERVAL_LOW_BUDGET_MS,
  POLL_INTERVAL_WEBHOOK_MS,
  WAKE_GAP_MS,
  WEBHOOK_FAILURES_FAILING,
  createInboxStore,
  handleLinearWebhook,
  lastVerifiedWebhookMs,
  createIntakePollSource,
  createLinearClient,
  createLinearTracker,
  LinearEntityNotFoundError,
  LinearRateLimitError,
  linearBudget,
  linearCommentOf,
  createLinearLedger,
  type LinearLedger,
  openLinear,
  pollIntervalMs,
  sleepGapMs,
  startCatchUpPoller,
  webhookChecksNeeded,
  type LinearAuth,
  type LinearRateBudget,
  type AcceptedLinearEvent,
  type Sleeper,
} from "../src/linear";
import { tempHome } from "./helpers";
import { seed } from "./pglite-fixtures";
import { tempStore } from "./pglite";
import { waitFor as waitForCondition } from "./wait-for";

const NOW = 1_700_000_000_000;
const TEAM = "team_1";

async function stoppedItem(db: Db): Promise<{ id: string }> {
  const [item] = await db.run((q) =>
    q.all(
      q.orm
        .select({ id: q.t.workItem.id })
        .from(q.t.workItem)
        .where(eq(q.t.workItem.linearIssueId, "iss_stop")),
    ),
  );
  if (item === undefined) throw new Error("missing work item");
  return item;
}

describe("linear intake poll", () => {
  test.each(["webhook", "poller"] as const)(
    "%s holds the shared claim while the other delivery path sees the same event",
    async (first) => {
      const { db, close } = await tempStore();
      const store = createInboxStore(db);
      const body = JSON.stringify({
        type: "AgentSessionEvent",
        action: "created",
        webhookTimestamp: NOW,
        agentSession: { id: "shared-session", issueId: "shared-issue" },
      });
      const seen: string[] = [];
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const onEvent = async (event: AcceptedLinearEvent) => {
        seen.push(event.dedupeKey);
        await held;
      };
      const webhook = () =>
        handleLinearWebhook(
          new Request("http://localhost/webhooks/linear", {
            method: "POST",
            body,
            headers: {
              "linear-signature": createHmac("sha256", "secret").update(body).digest("hex"),
              "linear-delivery": "shared-delivery",
            },
          }),
          "secret",
          { store, onEvent, now: () => NOW },
        );
      if (first === "webhook") await webhook();
      else
        await store.commit({
          dedupeKey: "session:shared-session:created",
          deliveryId: null,
          source: "poll",
          action: "created",
          sessionId: "shared-session",
          issueId: "shared-issue",
          activityId: null,
          body: null,
          signal: null,
          updatedAtMs: NOW,
          payload: "{}",
        });
      const waits: number[] = [];
      const poller = startCatchUpPoller({
        source: sourceFrom(async () => emptyPage()),
        store,
        onEvent,
        sleeper: recordingSleeper(waits, hold()),
        now: () => NOW,
      });
      try {
        await waitFor(() => seen.length === 1);
        if (first === "poller") expect((await webhook()).status).toBe(200);
        else await waitFor(() => waits.length > 0);
        expect(seen).toEqual(["session:shared-session:created"]);
        expect(await store.listUnhandled()).toHaveLength(1);
        release();
        await waitFor(async () => (await store.listUnhandled()).length === 0);
        await poller.pollNow();
        expect(seen).toHaveLength(1);
      } finally {
        release();
        await poller.stop();
        await close();
      }
    },
  );

  test("preserves every own active session without any agent activities", async () => {
    const { db, close } = await tempStore();
    const seen: AcceptedLinearEvent[] = [];
    const { client } = scripted(() => ({
      ...page([issue("iss_delegate", "ENG-8", [], "app_1")]),
      agentSessions: {
        nodes: [
          session("session-old", "iss_delegate", NOW - 1_000),
          session("session-new", "iss_delegate", NOW),
          {
            ...session("session-ended", "iss_delegate", NOW + 3_000),
            endedAt: new Date(NOW + 4_000).toISOString(),
          },
          {
            ...session("session-dismissed", "iss_delegate", NOW + 3_000),
            dismissedAt: new Date(NOW + 4_000).toISOString(),
          },
          {
            ...session("session-other-app", "iss_delegate", NOW + 1_000),
            appUser: { id: "other" },
          },
          {
            ...session("session-other-team", "iss_delegate", NOW + 2_000),
            issue: { id: "iss_delegate", team: { id: "other-team", key: "OTHER" } },
          },
        ],
      },
    }));
    const poller = startCatchUpPoller({
      source: createIntakePollSource(client, { teamId: TEAM }),
      store: createInboxStore(db),
      onEvent: (event) => {
        seen.push(event);
      },
      sleeper: blockedSleeper(),
      now: () => NOW,
    });
    await waitFor(() => seen.length > 0);
    await poller.stop();
    await poller.settled;
    await close();
    expect(seen.map((event) => event.sessionId)).toEqual(["session-old", "session-new"]);
  });

  test.each([200, 400])(
    "the Linear client reports a missing entity with HTTP %i as LinearEntityNotFoundError",
    async (status) => {
      const client = createLinearClient({
        auth: AUTH,
        fetch: async () =>
          new Response(
            JSON.stringify({ errors: [{ message: "Entity not found: AgentSession" }] }),
            { status, headers: { "content-type": "application/json" } },
          ),
      });
      const failure = await client.query("query { x }", {}).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(LinearEntityNotFoundError);
      expect((failure as LinearEntityNotFoundError).entity).toBe("AgentSession");
    },
  );

  test("a session deleted in Linear is skipped and does not block later sessions", async () => {
    const { db, close } = await tempStore();
    const store = createInboxStore(db);
    const seen: (string | null)[] = [];
    const attempts: (string | null)[] = [];
    const { client } = scripted(() => ({
      ...page([issue("iss_gone", "ENG-8", [], "app_1"), issue("iss_live", "ENG-9", [], "app_1")]),
      agentSessions: {
        nodes: [
          session("session-gone", "iss_gone", NOW - 1_000),
          session("session-live", "iss_live", NOW),
        ],
      },
    }));
    const poller = startCatchUpPoller({
      source: createIntakePollSource(client, { teamId: TEAM }),
      store,
      onEvent: (event) => {
        attempts.push(event.sessionId);
        if (event.sessionId === "session-gone")
          throw new LinearEntityNotFoundError("Entity not found: AgentSession");
        seen.push(event.sessionId);
      },
      sleeper: blockedSleeper(),
      now: () => NOW,
    });
    await waitFor(() => seen.length > 0);
    await poller.pollNow();
    await poller.stop();
    await poller.settled;
    await close();
    expect(seen).toEqual(["session-live"]);
    expect(attempts.filter((id) => id === "session-gone")).toEqual(["session-gone"]);
  });

  test("a session waiting for a runner slot does not block later sessions and is retried", async () => {
    const { db, close } = await tempStore();
    const store = createInboxStore(db);
    const seen: (string | null)[] = [];
    let busy = true;
    const { client } = scripted(() => ({
      ...page([issue("iss_busy", "ENG-8", [], "app_1"), issue("iss_next", "ENG-9", [], "app_1")]),
      agentSessions: {
        nodes: [
          session("session-busy", "iss_busy", NOW - 1_000),
          session("session-next", "iss_next", NOW),
        ],
      },
    }));
    const poller = startCatchUpPoller({
      source: createIntakePollSource(client, { teamId: TEAM }),
      store,
      onEvent: (event) => {
        if (event.sessionId === "session-busy" && busy) throw new RunnerSlotsBusyError();
        seen.push(event.sessionId);
      },
      sleeper: blockedSleeper(),
      now: () => NOW,
    });
    await waitFor(() => seen.includes("session-next"));
    busy = false;
    await poller.pollNow();
    await poller.stop();
    await poller.settled;
    await close();
    expect(seen).toEqual(["session-next", "session-busy"]);
  });

  test.each([false, true])(
    "an issue delegated again into its earlier session is taken in again unless it has a task (task=%s)",
    async (withTask) => {
      const { db, close } = await tempStore();
      const store = createInboxStore(db);
      if (withTask) await insertQueuedItem(db, { sessionKey: "session-reused" });
      const created: string[] = [];
      let polls = 0;
      const { client } = scripted(() => {
        polls += 1;
        return {
          ...page([
            {
              ...issue("iss_back", "ENG-8", [], "app_1"),
              updatedAt: new Date(NOW + polls * 1_000).toISOString(),
            },
          ]),
          agentSessions: { nodes: [session("session-reused", "iss_back", NOW - 1_000)] },
        };
      });
      const poller = startCatchUpPoller({
        source: createIntakePollSource(client, { teamId: TEAM }),
        store,
        db,
        onEvent: (event) => {
          if (event.action !== "created") return;
          created.push(event.dedupeKey);
          return created.length > 1;
        },
        sleeper: blockedSleeper(),
        now: () => NOW,
      });
      await waitFor(() => created.length > 0);
      await poller.pollNow();
      await store.setCursor("delegated:iss_back", NOW + 120_000);
      await poller.pollNow();
      await poller.pollNow();
      await poller.stop();
      await poller.settled;
      await close();
      expect(created.length).toBe(withTask ? 1 : 2);
    },
  );

  test.each([false, true])(
    "a reused session delegated again starts work unless it already has a task (task=%s)",
    async (withTask) => {
      const { db, close } = await tempStore();
      const store = createInboxStore(db);
      if (withTask) await insertQueuedItem(db, { sessionKey: "session-again" });
      const created: string[] = [];
      const { client } = scripted(() => ({
        ...page([]),
        agentSessions: { nodes: [session("session-again", "iss_again", NOW - 60_000)] },
      }));
      const poller = startCatchUpPoller({
        source: createIntakePollSource(client, { teamId: TEAM }),
        store,
        db,
        onEvent: (event) => {
          if (event.action === "created" && event.sessionId === "session-again")
            created.push(event.dedupeKey);
        },
        sleeper: blockedSleeper(),
        now: () => NOW,
      });
      await waitFor(() => created.length > 0);
      await store.setCursor("delegated:iss_again", NOW + 60_000);
      await poller.pollNow();
      await poller.pollNow();
      await poller.stop();
      await poller.settled;
      await close();
      expect(created.length).toBe(withTask ? 1 : 2);
    },
  );

  test.each([true, false])(
    "attaches a late session once with issue present=%s",
    async (issuePresent) => {
      const { db, close } = await tempStore();
      const store = createInboxStore(db);
      const seen: AcceptedLinearEvent[] = [];
      let polls = 0;
      const { client } = scripted(() => {
        polls += 1;
        return {
          ...page(polls === 1 || issuePresent ? [issue("iss_delegate", "ENG-8", [], "app_1")] : []),
          agentSessions: {
            nodes: polls === 1 ? [] : [session("session-late", "iss_delegate", NOW)],
          },
        };
      });
      const poller = startCatchUpPoller({
        source: createIntakePollSource(client, { teamId: TEAM }),
        store,
        onEvent: (event) => {
          seen.push(event);
        },
        sleeper: blockedSleeper(),
        now: () => NOW + 60_000,
      });
      await waitFor(() => seen.length > 0);
      await poller.pollNow();
      await poller.pollNow();
      await poller.stop();
      await poller.settled;
      await close();
      expect(seen.map((event) => event.sessionId)).toEqual([null, "session-late"]);
    },
  );

  test.each([
    { team: "cda507e8-3b78-4fe3-a6c1-170e8a82508f", field: "id" },
    { team: "ENG", field: "key" },
  ])("uses a typed team filter for $field", async ({ team, field }) => {
    const { client } = scripted(({ query, variables }) => {
      expect(query).toContain("$team: TeamFilter!");
      expect(variables["team"]).toEqual({ [field]: { eq: team } });
      return page([]);
    });
    const source = createIntakePollSource(client, { teamId: team });
    const result = await source.poll(NOW);
    expect(result.queried).toBe(true);
    expect(result.caughtUp).toBe(true);
  });

  test("polls every team when none is configured and keeps sessions from any team", async () => {
    const { client } = scripted(({ query, variables }) => {
      expect(query).toContain("$team: TeamFilter!");
      expect(variables["team"]).toEqual({});
      return {
        ...page([issue("iss_any", "OPS-1", [], "app_1")]),
        agentSessions: {
          nodes: [
            {
              ...session("session-ops", "iss_any", NOW),
              issue: { id: "iss_any", team: { id: "team_ops", key: "OPS" } },
            },
          ],
        },
      };
    });
    const result = await createIntakePollSource(client, { teamId: null }).poll(NOW);
    expect(result.queried).toBe(true);
    expect(result.caughtUp).toBe(true);
    expect(result.issues.map((polled) => polled.id)).toEqual(["iss_any"]);
    expect(result.sessions.map((polled) => polled.id)).toEqual(["session-ops"]);
  });

  test("a runtime without a configured team catches up and reports when", async () => {
    const home = tempHome();
    const secrets = join(home, "secrets");
    mkdirSync(secrets, { recursive: true });
    const { db, close } = await tempStore();
    const queries: string[] = [];
    const linear = await openLinear({
      db,
      store: db,
      secretsDir: secrets,
      env: { LINEAR_ACCESS_TOKEN: "token" },
      fetch: async (_url, init) => {
        queries.push(String(init?.body));
        return json(emptyData());
      },
    });
    expect((await linear.usage()).lastCatchUpMs).toBeNull();
    const running = await linear.start();
    await running.pollDue();
    await waitFor(async () => (await createInboxStore(db).getCursor("linear")) !== null);
    expect(queries.some((body) => body.includes("IntakePoll"))).toBe(true);
    expect((await linear.usage()).lastCatchUpMs).toBe(
      await createInboxStore(db).getCursor("linear"),
    );
    await running.stop();
    await close();
  });

  test("logs a rate-limited poll with its wait", async () => {
    const { db, close } = await tempStore();
    const errors: string[] = [];
    const restoreJournal = setJournalSink((line) => errors.push(line));
    const waits: number[] = [];
    const poller = startCatchUpPoller({
      source: {
        async poll() {
          throw new LinearRateLimitError(42_000, rateBudget({ requestsRemaining: 0 }));
        },
      },
      store: createInboxStore(db),
      onEvent: () => {},
      sleeper: recordingSleeper(waits, hold()),
      now: () => NOW,
    });
    try {
      await waitFor(() => waits.length > 0);
      expect(errors).toEqual([
        "catch item=none operation=poller.startCatchUpPoller.pollOnce expected=rate limited; retrying in 60s error=Linear GraphQL: RATELIMITED",
      ]);
    } finally {
      restoreJournal();
      await poller.stop();
      await close();
    }
  });

  test("polls once a minute without a verified webhook, never faster", () => {
    expect(pollIntervalMs({ now: NOW, lastWebhookMs: null })).toBe(POLL_INTERVAL_FAILING_MS);
    expect(POLL_INTERVAL_FAILING_MS).toBe(60_000);
    expect(
      sleepGapMs({ previousWallMs: 0, previousMonoMs: 0, wallMs: 120_000, monoMs: 1_000 }),
    ).toBeGreaterThan(WAKE_GAP_MS);
    expect(webhookChecksNeeded({})).toBe(false);
    expect(webhookChecksNeeded({ LINEAR_WEBHOOKS: "true" })).toBe(true);
    expect(webhookChecksNeeded({ LINEAR_WEBHOOKS: "1" })).toBe(true);
  });

  test("keeps a 10 to 15 minute backstop unless webhooks look broken, and 5 minutes on a low budget", () => {
    expect(POLL_INTERVAL_WEBHOOK_MS).toBeGreaterThanOrEqual(10 * 60_000);
    expect(POLL_INTERVAL_WEBHOOK_MS).toBeLessThanOrEqual(15 * 60_000);
    expect(3_600_000 / POLL_INTERVAL_WEBHOOK_MS).toBeLessThanOrEqual(10);
    const quiet = { now: NOW, lastWebhookMs: NOW - 24 * 3_600_000 };
    expect(pollIntervalMs(quiet)).toBe(POLL_INTERVAL_WEBHOOK_MS);
    expect(pollIntervalMs({ ...quiet, webhookFailures: WEBHOOK_FAILURES_FAILING - 1 })).toBe(
      POLL_INTERVAL_WEBHOOK_MS,
    );
    expect(pollIntervalMs({ ...quiet, webhookFailures: WEBHOOK_FAILURES_FAILING })).toBe(
      POLL_INTERVAL_FAILING_MS,
    );
    expect(pollIntervalMs({ ...quiet, missedDeliveryMs: NOW })).toBe(POLL_INTERVAL_FAILING_MS);
    expect(pollIntervalMs({ ...quiet, missedDeliveryMs: quiet.lastWebhookMs - 1 })).toBe(
      POLL_INTERVAL_FAILING_MS,
    );
    expect(pollIntervalMs({ ...quiet, missedDeliveryMs: NOW - 1, lastSessionWebhookMs: NOW })).toBe(
      POLL_INTERVAL_WEBHOOK_MS,
    );

    const low = rateBudget({
      requestsRemaining: 199,
      requestsLimit: 1_000,
      requestsResetMs: NOW + 1,
    });
    const broken = { now: NOW, lastWebhookMs: null };
    expect(pollIntervalMs({ ...broken, budget: low })).toBe(POLL_INTERVAL_LOW_BUDGET_MS);
    expect(pollIntervalMs({ ...quiet, budget: low })).toBe(POLL_INTERVAL_WEBHOOK_MS);
    expect(pollIntervalMs({ ...broken, now: NOW + 1, budget: low })).toBe(POLL_INTERVAL_FAILING_MS);
    const enough = rateBudget({ requestsRemaining: 200, requestsLimit: 1_000 });
    expect(pollIntervalMs({ ...broken, budget: enough })).toBe(POLL_INTERVAL_FAILING_MS);
    expect(pollIntervalMs({ ...broken, budget: rateBudget({}) })).toBe(POLL_INTERVAL_FAILING_MS);
  });

  test("waits out the backstop interval after a verified webhook and keeps it through a quiet hour", async () => {
    const { db, close } = await tempStore();
    const store = createInboxStore(db);
    const waits: number[] = [];
    const gate = hold();
    let clock = NOW;
    const poller = startCatchUpPoller({
      source: sourceFrom(async () => emptyPage()),
      store,
      onEvent: () => {},
      sleeper: recordingSleeper(waits, gate),
      now: () => clock,
      mono: () => clock - NOW,
    });
    await waitFor(() => waits.length > 0);
    expect(waits[0]).toBe(POLL_INTERVAL_FAILING_MS);

    const body = JSON.stringify({
      type: "AgentSessionEvent",
      action: "created",
      webhookTimestamp: NOW,
      agentSession: { id: "session-webhook", issueId: "iss_webhook" },
    });
    const response = await handleLinearWebhook(
      new Request("http://127.0.0.1/webhooks/linear", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "linear-signature": createHmac("sha256", "secret").update(body).digest("hex"),
          "linear-delivery": "delivery-1",
        },
        body,
      }),
      "secret",
      { store, now: () => NOW },
    );
    expect(response.status).toBe(200);
    expect(await lastVerifiedWebhookMs(store)).toBe(NOW);
    gate.release?.();
    await waitFor(() => waits.length > 1);
    expect(waits[1]).toBe(POLL_INTERVAL_WEBHOOK_MS);

    clock = NOW + 2 * 3_600_000;
    gate.release?.();
    await waitFor(() => waits.length > 2);
    expect(waits[2]).toBe(POLL_INTERVAL_WEBHOOK_MS);
    await poller.stop();
    await poller.settled;
    await close();
  });

  test("waits 5 minutes while the remembered request budget is under 20%", async () => {
    const { db, close } = await tempStore();
    const store = createInboxStore(db);
    const waits: number[] = [];
    const gate = hold();
    let clock = NOW;
    const budget = rateBudget({
      requestsRemaining: 100,
      requestsLimit: 1_000,
      requestsResetMs: NOW + 600_000,
    });
    const poller = startCatchUpPoller({
      source: {
        async poll() {
          return {
            sessions: [],
            issues: [],
            comments: [],
            activities: [],
            budget,
            caughtUp: true,
            queried: true,
          };
        },
      },
      store,
      onEvent: () => {},
      sleeper: recordingSleeper(waits, gate),
      now: () => clock,
      mono: () => clock - NOW,
    });
    await waitFor(() => waits.length > 0);
    expect(poller.budget()).toEqual(budget);
    expect(waits[0]).toBe(POLL_INTERVAL_LOW_BUDGET_MS);

    clock = NOW + 600_000;
    gate.release?.();
    await waitFor(() => waits.length > 1);
    expect(waits[1]).toBe(POLL_INTERVAL_FAILING_MS);
    await poller.stop();
    await poller.settled;
    await close();
  });

  test("picks up a labeled issue and a delegated issue within one tick", async () => {
    const { db, close } = await tempStore();
    const store = createInboxStore(db);
    const seen: string[] = [];
    let polls = 0;
    const { client } = scripted(({ query }) => {
      expect(query).toContain("IntakePoll");
      polls += 1;
      return page([
        issue("iss_label", "ENG-9", ["paws"], null),
        issue("iss_delegate", "ENG-8", [], "app_1"),
        issue("iss_other", "ENG-7", ["bug"], "someone"),
      ]);
    });
    const poller = startCatchUpPoller({
      source: createIntakePollSource(client, { teamId: TEAM }),
      store,
      onEvent: (event) => {
        seen.push(event.issueId ?? "");
      },
      sleeper: blockedSleeper(),
      now: () => NOW,
    });
    await waitFor(async () => seen.length === 2 && (await store.getCursor("linear")) === NOW);
    expect(polls).toBe(1);
    expect(seen.sort()).toEqual(["iss_delegate", "iss_label"]);
    await poller.stop();
    await poller.settled;
    await close();
  });

  test("a labeled parent with three sub-issues keeps blocks order", async () => {
    const { db, close } = await tempStore();
    const store = createInboxStore(db);
    const { client } = scripted(({ query }) => {
      if (query.includes("IntakePoll")) {
        return page([issue("parent", "ENG-1", ["paws"], null)]);
      }
      if (query.includes("IssueSnapshot")) return snapshotPage();
      return relationsPage();
    });
    const tracker = createLinearTracker(client);
    let identifiers: string[] = [];
    const poller = startCatchUpPoller({
      source: createIntakePollSource(client, { teamId: TEAM }),
      store,
      db,
      onEvent: async (event) => {
        if (event.action !== "created" || event.issueId === null) return;
        const result = await intakeDelegatedIssue(db, tracker, {
          linearIssueId: event.issueId,
          sessionId: event.sessionId,
        });
        if (result.ok) identifiers = result.items.map((item) => item.linearIdentifier);
      },
      sleeper: blockedSleeper(),
      now: () => NOW,
    });
    await waitFor(() => identifiers.length === 3);
    expect(identifiers).toEqual(["ENG-2", "ENG-3", "ENG-4"]);
    await poller.stop();
    await poller.settled;
    await close();
  });

  test("a duplicate page is processed once and the cursor survives restart", async () => {
    const { db, close } = await tempStore();
    const store = createInboxStore(db);
    const seen: string[] = [];
    const sinces: string[] = [];
    const labeled = issue("iss_dup", "ENG-1", ["Paws"], null);
    const fetchPage = ({ variables }: { variables: Record<string, unknown> }) => {
      sinces.push(String(variables["since"]));
      return page([labeled, labeled]);
    };
    const first = scripted(fetchPage);
    const poller = startCatchUpPoller({
      source: createIntakePollSource(first.client, { teamId: TEAM }),
      store,
      onEvent: (event) => {
        seen.push(event.dedupeKey);
      },
      sleeper: blockedSleeper(),
      now: () => NOW,
    });
    await waitFor(async () => seen.length === 1 && (await store.getCursor("linear")) === NOW);
    await poller.stop();
    await poller.settled;

    const cursor = await store.getCursor("linear");
    const second = scripted(fetchPage);
    const again = startCatchUpPoller({
      source: createIntakePollSource(second.client, { teamId: TEAM }),
      store,
      onEvent: (event) => {
        seen.push(event.dedupeKey);
      },
      sleeper: blockedSleeper(),
      now: () => NOW,
    });
    await waitFor(() => sinces.length >= 2);
    const since = Date.parse(sinces[1] ?? "");
    expect(cursor).toBe(NOW);
    expect(since).toBeLessThanOrEqual(cursor ?? 0);
    expect((cursor ?? 0) - since).toBeLessThanOrEqual(5_000);
    expect(seen).toEqual(["issue:iss_dup:intake"]);
    expect(await db.run((q) => q.all(q.orm.select().from(q.t.inboxEvent)))).toHaveLength(1);
    await again.stop();
    await again.settled;
    await close();
  });

  test("RATELIMITED backs off, keeps the cursor, and resumes", async () => {
    const { db, close } = await tempStore();
    const store = createInboxStore(db);
    const seen: string[] = [];
    let calls = 0;
    let clock = NOW;
    const ledger = createLinearLedger({ now: () => clock, log: () => {} });
    const { client } = scripted(() => {
      calls += 1;
      if (calls === 1) {
        return new Response(
          JSON.stringify({
            errors: [
              {
                message: "Rate limit exceeded",
                extensions: {
                  code: "RATELIMITED",
                  meta: { rateLimitResult: { reset: NOW + 30_000 } },
                },
              },
            ],
          }),
          {
            status: 429,
            headers: {
              "content-type": "application/json",
              "retry-after": "30",
              "x-complexity": "80",
              "x-ratelimit-requests-remaining": "0",
              "x-ratelimit-complexity-remaining": "0",
            },
          },
        );
      }
      return json(page([issue("iss_later", "ENG-5", ["paws"], null)]), {
        "x-complexity": "12",
        "x-ratelimit-requests-remaining": "1490",
        "x-ratelimit-complexity-remaining": "240000",
      });
    }, ledger);
    const waits: number[] = [];
    const gate = hold();
    const poller = startCatchUpPoller({
      source: createIntakePollSource(client, { teamId: TEAM }),
      store,
      onEvent: (event) => {
        seen.push(event.issueId ?? "");
      },
      sleeper: recordingSleeper(waits, gate),
      now: () => NOW,
    });
    await waitFor(() => waits.length > 0);
    expect(seen).toEqual([]);
    expect(await store.getCursor("linear")).toBeNull();
    expect(waits[0]).toBeGreaterThanOrEqual(30_000);
    expect(poller.budget()).toMatchObject({
      complexity: 80,
      requestsRemaining: 0,
      complexityRemaining: 0,
    });
    expect(linearBudget(client)?.complexity).toBe(80);
    clock = NOW + 60_000;
    gate.release?.();
    await waitFor(async () => seen.length === 1 && (await store.getCursor("linear")) === NOW);
    expect(seen).toEqual(["iss_later"]);
    expect(poller.budget()).toMatchObject({ complexity: 12, requestsRemaining: 1490 });
    await poller.stop();
    await poller.settled;
    await close();
  });

  test("catch-up records ordinary comments with their author, app flag, parent and team once", async () => {
    const { db, close } = await tempStore();
    const store = createInboxStore(db);
    const seen: AcceptedLinearEvent[] = [];
    const comment = {
      id: "c_plain",
      body: "Please keep the old flag.",
      createdAt: "2026-01-02T00:00:00.000Z",
      updatedAt: "2026-01-02T00:00:05.000Z",
      user: { id: "user_1", app: false },
      parent: { id: "c_root" },
      botActor: null,
      issue: { id: "iss_1", team: { id: TEAM } },
    };
    const appComment = {
      ...comment,
      id: "c_app",
      body: "Synced from another tool.",
      user: { id: "app_user_1", app: true },
      parent: null,
    };
    const { client } = scripted(({ query }) => {
      if (!query.includes("IntakePoll")) return { issue: emptyRelations() };
      return page([], [comment, appComment]);
    });
    const slept = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    let sleeps = 0;
    let wake = () => {};
    const poller = startCatchUpPoller({
      source: createIntakePollSource(client, { teamId: TEAM }),
      store,
      db,
      onEvent: async (event) => {
        seen.push(event);
      },
      sleeper: {
        wait() {
          slept[sleeps++]?.resolve();
          return new Promise<void>((resolve) => {
            wake = resolve;
          });
        },
        wake: () => wake(),
      },
      now: () => NOW,
    });
    await slept[0]!.promise;
    wake();
    await slept[1]!.promise;
    await poller.stop();
    await poller.settled;
    expect(seen).toHaveLength(2);
    expect(seen[0]!.dedupeKey).toBe(`comment:c_plain:at:${Date.parse(comment.updatedAt)}`);
    expect(linearCommentOf(seen[0]!)).toMatchObject({
      commentId: "c_plain",
      issueId: "iss_1",
      teamId: TEAM,
      authorId: "user_1",
      actorType: "user",
      parentId: "c_root",
      botActor: null,
      createdAtMs: Date.parse(comment.createdAt),
      updatedAtMs: Date.parse(comment.updatedAt),
      source: "poll",
    });
    expect(linearCommentOf(seen[1]!)).toMatchObject({
      commentId: "c_app",
      authorId: "app_user_1",
      actorType: "app",
      parentId: null,
      source: "poll",
    });
    await close();
  });

  test("label removal, /paws stop, and an agent stop submit stop commands", async () => {
    const { db, close } = await tempStore();
    const store = createInboxStore(db);
    const commands: { type: string; itemId: string }[] = [];
    let tick = 0;
    const { client } = scripted(({ query }) => {
      if (!query.includes("IntakePoll")) {
        if (query.includes("IssueSnapshot")) return loneSnapshot();
        return { issue: emptyRelations() };
      }
      tick += 1;
      if (tick === 1) return page([issue("iss_stop", "ENG-9", ["paws"], null)]);
      return page(
        [issue("iss_stop", "ENG-9", [], null)],
        [
          {
            id: "c_stop",
            body: "/paws stop",
            updatedAt: "2026-01-02T00:00:00.000Z",
            issue: { id: "iss_stop" },
          },
        ],
        [
          {
            id: "act_stop",
            updatedAt: "2026-01-02T00:00:01.000Z",
            signal: "stop",
            agentSession: { id: "ses_stop", issue: { id: "iss_stop" } },
            content: { __typename: "AgentActivityPromptContent", body: "halt", type: "prompt" },
          },
        ],
      );
    });
    const tracker = createLinearTracker(client);
    const gate = hold();
    const waits: number[] = [];
    const poller = startCatchUpPoller({
      source: createIntakePollSource(client, { teamId: TEAM }),
      store,
      db,
      onEvent: async (event) => {
        if (event.action !== "created" || event.issueId === null) return;
        const result = await intakeDelegatedIssue(db, tracker, {
          linearIssueId: event.issueId,
        });
        if (result.ok)
          for (const item of result.items)
            await configureWorkItem(db, item.id, { sessionKey: "ses_stop" });
      },
      submitCommand: async (command) => {
        commands.push({ type: command.type, itemId: command.itemId });
      },
      sleeper: recordingSleeper(waits, gate),
      now: () => NOW,
    });
    await waitFor(() => waits.length > 0);
    expect(commands).toEqual([]);
    gate.release?.();
    await waitFor(() => commands.length === 3);
    expect(commands.every((command) => command.type === "stop")).toBe(true);
    const item = await stoppedItem(db);
    expect(commands.some((command) => command.itemId === item.id)).toBe(true);
    expect(new Set(commands.map((command) => command.itemId))).toEqual(new Set([item.id]));
    await poller.stop();
    await poller.settled;
    await close();
  });

  test("a poll that finds a delegated issue undelegated stops its tasks", async () => {
    const { db, close } = await tempStore();
    const store = createInboxStore(db);
    const commands: { type: string; itemId: string }[] = [];
    let tick = 0;
    const { client } = scripted(({ query }) => {
      if (!query.includes("IntakePoll")) {
        if (query.includes("IssueSnapshot")) return loneSnapshot();
        return { issue: emptyRelations() };
      }
      tick += 1;
      return page([issue("iss_stop", "ENG-9", [], tick === 1 ? "app_1" : null)]);
    });
    const tracker = createLinearTracker(client);
    const gate = hold();
    const waits: number[] = [];
    const poller = startCatchUpPoller({
      source: createIntakePollSource(client, { teamId: TEAM }),
      store,
      db,
      onEvent: async (event) => {
        if (event.action !== "created" || event.issueId === null) return;
        const result = await intakeDelegatedIssue(db, tracker, {
          linearIssueId: event.issueId,
        });
        if (result.ok)
          for (const item of result.items)
            await configureWorkItem(db, item.id, { sessionKey: "ses_stop" });
      },
      submitCommand: async (command) => {
        commands.push({ type: command.type, itemId: command.itemId });
      },
      sleeper: recordingSleeper(waits, gate),
      now: () => NOW,
    });
    await waitFor(() => waits.length > 0);
    expect(commands).toEqual([]);
    gate.release?.();
    await waitFor(() => commands.length === 1);
    const item = await stoppedItem(db);
    expect(commands).toEqual([{ type: "stop", itemId: item.id }]);
    await poller.stop();
    await poller.settled;
    await close();
  });
});

function emptyPage(): unknown {
  return emptyData();
}

function emptyData(): Record<string, unknown> {
  return {
    viewer: { id: "app_1" },
    issues: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
    comments: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
    agentActivities: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
  };
}

function page(
  issues: Record<string, unknown>[],
  comments: Record<string, unknown>[] = [],
  activities: Record<string, unknown>[] = [],
): Record<string, unknown> {
  return {
    viewer: { id: "app_1" },
    issues: { nodes: issues, pageInfo: { hasNextPage: false, endCursor: null } },
    comments: { nodes: comments, pageInfo: { hasNextPage: false, endCursor: null } },
    agentActivities: { nodes: activities, pageInfo: { hasNextPage: false, endCursor: null } },
  };
}

function issue(
  id: string,
  identifier: string,
  labels: string[],
  delegate: string | null,
): Record<string, unknown> {
  return {
    id,
    identifier,
    updatedAt: "2026-01-01T00:00:00.000Z",
    delegate: delegate === null ? null : { id: delegate },
    labels: { nodes: labels.map((name) => ({ name })) },
  };
}

function session(id: string, issueId: string, createdAt: number): Record<string, unknown> {
  return {
    id,
    createdAt: new Date(createdAt).toISOString(),
    updatedAt: new Date(createdAt).toISOString(),
    appUser: { id: "app_1" },
    issue: { id: issueId, team: { id: TEAM, key: "ENG" } },
  };
}

function snapshotPage(): Record<string, unknown> {
  return {
    issue: {
      id: "parent",
      identifier: "ENG-1",
      title: "Add CSV export",
      description: null,
      children: {
        nodes: [
          { id: "c", identifier: "ENG-4", title: "decision", subIssueSortOrder: 3 },
          { id: "a", identifier: "ENG-2", title: "export endpoint", subIssueSortOrder: 1 },
          { id: "b", identifier: "ENG-3", title: "same file", subIssueSortOrder: 2 },
        ],
        pageInfo: { hasNextPage: false, endCursor: null },
      },
    },
  };
}

function relationsPage(): Record<string, unknown> {
  return {
    issue: {
      id: "parent",
      relations: {
        nodes: [{ type: "blocks", issue: { id: "a" }, relatedIssue: { id: "b" } }],
        pageInfo: { hasNextPage: false, endCursor: null },
      },
      inverseRelations: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
    },
  };
}

function loneSnapshot(): Record<string, unknown> {
  return {
    issue: {
      id: "iss_stop",
      identifier: "ENG-9",
      title: "Fix the header",
      description: null,
      children: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
    },
  };
}

function emptyRelations(): Record<string, unknown> {
  return {
    id: "iss_stop",
    relations: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
    inverseRelations: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
  };
}

const AUTH: LinearAuth = {
  hasToken: async () => true,
  ensureFresh: async () => "token",
  forceRefresh: async () => "token",
};

function scripted(
  handler: (input: { query: string; variables: Record<string, unknown> }) => unknown,
  ledger?: LinearLedger,
): { client: ReturnType<typeof createLinearClient> } {
  const fetchImpl = async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as {
      query: string;
      variables: Record<string, unknown>;
    };
    const result = handler(body);
    if (result instanceof Response) return result;
    return json(result);
  };
  return { client: createLinearClient({ auth: AUTH, fetch: fetchImpl, ledger }) };
}

function sourceFrom(handler: () => Promise<unknown>) {
  return createIntakePollSource(
    {
      async query() {
        return handler();
      },
    },
    { teamId: TEAM },
  );
}

function json(data: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ data }), {
    status: 200,
    headers: { "content-type": "application/json", ...headers },
  });
}

function rateBudget(overrides: Partial<LinearRateBudget>): LinearRateBudget {
  return {
    requestsRemaining: null,
    requestsLimit: null,
    requestsResetMs: null,
    complexityRemaining: null,
    complexityLimit: null,
    complexityResetMs: null,
    complexity: null,
    ...overrides,
  };
}

function hold(): { release: (() => void) | null } {
  return { release: null };
}

function recordingSleeper(waits: number[], gate: { release: (() => void) | null }): Sleeper {
  return {
    wait(ms) {
      waits.push(ms);
      return new Promise<void>((resolve) => {
        gate.release = resolve;
      });
    },
    wake() {
      gate.release?.();
      gate.release = null;
    },
  };
}

function blockedSleeper(): Sleeper {
  let resolveWait: (() => void) | null = null;
  return {
    wait: () =>
      new Promise((resolve) => {
        resolveWait = resolve;
      }),
    wake() {
      resolveWait?.();
      resolveWait = null;
    },
  };
}

async function waitFor(ready: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 1_000;
  while (!(await ready())) {
    if (Date.now() > deadline) throw new Error("timed out waiting for the poller");
    await Bun.sleep(10);
  }
}

test("stopping joins a manual Linear poll before its final SQLite write", async () => {
  const { db, close } = await tempStore();
  const ready = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let polls = 0;
  const store = createInboxStore(db);
  const poller = startCatchUpPoller({
    db: db,
    store,
    onEvent() {},
    sleeper: blockedSleeper(),
    source: {
      async poll() {
        if (++polls === 2) {
          ready.resolve();
          await release.promise;
        }
        return {
          sessions: [],
          issues: [],
          comments: [],
          activities: [],
          budget: null,
          caughtUp: true,
          queried: true,
        };
      },
    },
  });
  try {
    await waitFor(async () => polls === 1 && (await store.getCursor("linear")) !== null);
    const manual = poller.pollNow();
    await ready.promise;
    let stopped = false;
    const stopping = poller.stop().then(() => {
      stopped = true;
    });
    await Bun.sleep(5);
    expect(stopped).toBe(false);
    expect(await store.getCursor("linear")).toBeNumber();
    release.resolve();
    await stopping;
    await manual;
    expect(stopped).toBe(true);
    await poller.pollNow();
    expect(polls).toBe(2);
  } finally {
    release.resolve();
    await poller.stop();
    await close();
  }
});

test("Linear runtime stop joins interrupted events and rejects new handlers before SQLite closes", async () => {
  const { db, close } = await tempStore();
  const ready = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const linear = await openLinear({
    db,
    store: db,
    secretsDir: join(tempHome(), "secrets"),
    env: { LINEAR_ACCESS_TOKEN: "fixture-token" },
    fetch: async () => json(emptyData()),
    followUp: async () => {
      ready.resolve();
      await release.promise;
      await seed(db, (q) =>
        q.orm
          .update(q.t.inboxEvent)
          .set({ handled: 1 })
          .where(eq(q.t.inboxEvent.dedupeKey, "accepted")),
      );
    },
  });
  const running = await linear.start();
  await running.catchUp();
  const event: AcceptedLinearEvent = {
    dedupeKey: "accepted",
    deliveryId: null,
    source: "webhook",
    action: "prompted",
    sessionId: "session",
    issueId: "issue",
    activityId: "activity",
    body: "Request",
    signal: null,
    updatedAtMs: 1,
    payload: "{}",
  };
  await linear.webhook.store.commit(event);
  const accepted = Promise.resolve(linear.webhook.onEvent!(event)).then(
    () => null,
    (error: unknown) => error,
  );
  try {
    await ready.promise;
    let stopped = false;
    const stopping = running.stop().then(() => {
      stopped = true;
    });
    const refusal = () =>
      Promise.resolve(linear.webhook.onEvent!({ ...event, dedupeKey: "new" })).then(
        () => "",
        (error: unknown) => String(error),
      );
    await waitForCondition(async () => (await refusal()).includes("shutting down"), {
      what: "new Linear events to be refused",
    });
    expect(stopped).toBe(false);
    release.resolve();
    expect(await accepted).toMatchObject({ name: "AbortError" });
    await stopping;
    expect(stopped).toBe(true);
    expect(await linear.webhook.store.listUnhandled()).toEqual([]);
  } finally {
    release.resolve();
    await accepted;
    await running.stop();
    await close();
  }
});

test("a synchronous Linear adapter Stop joins the poll before SQLite can close", async () => {
  const { db, close } = await tempStore();
  const ready = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const store = createInboxStore(db);
  let polls = 0;
  let stopped = false;
  let stopping: Promise<void> | undefined;
  const poller = startCatchUpPoller({
    db: db,
    store,
    onEvent() {},
    sleeper: blockedSleeper(),
    source: {
      async poll() {
        if (++polls === 2) {
          stopping = poller.stop().then(() => {
            stopped = true;
          });
          ready.resolve();
          await release.promise;
        }
        return {
          sessions: [],
          issues: [],
          comments: [],
          activities: [],
          budget: null,
          caughtUp: true,
          queried: true,
        };
      },
    },
  });
  let manual: Promise<void> | undefined;
  try {
    await waitFor(async () => polls === 1 && (await store.getCursor("linear")) !== null);
    manual = poller.pollNow();
    await ready.promise;
    await Bun.sleep(5);
    expect(stopped).toBe(false);
    release.resolve();
    await stopping;
    await manual;
    expect(stopped).toBe(true);
    expect(await store.getCursor("linear")).toBeNumber();
  } finally {
    release.resolve();
    await manual;
    await poller.stop();
    await close();
  }
});

test("the catch-up poll ignores activities Paws posted itself", async () => {
  const { client } = scripted(() =>
    page(
      [],
      [],
      [
        {
          id: "act_thought",
          updatedAt: "2026-01-02T00:00:00.000Z",
          user: { id: "app_1" },
          agentSession: { id: "ses_1", issue: { id: "iss_1" } },
          content: { __typename: "AgentActivityThoughtContent" },
        },
        {
          id: "act_prompt",
          updatedAt: "2026-01-02T00:00:01.000Z",
          user: { id: "user_1" },
          agentSession: { id: "ses_1", issue: { id: "iss_1" } },
          content: { __typename: "AgentActivityPromptContent", body: "go on", type: "prompt" },
        },
      ],
    ),
  );
  const sighting = await createIntakePollSource(client, { teamId: TEAM }).poll(0);
  expect(sighting.activities.map((activity) => activity.id)).toEqual(["act_prompt"]);
});

import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ALERT_DESTINATIONS_PATH,
  alertDeliverer,
  handleAlertDestinationsRequest,
} from "../src/alert-destinations";
import { FakeClock, ulid } from "../src/core";
import { useDatabaseSecrets } from "../src/credentials";
import {
  alertFactsSteps,
  deadOutboxCountSteps,
  OutboxDispatcher,
  readSecretSteps,
  recordCostBudgetLevelsSteps,
  saveCostBudgetSteps,
  secretVersionsSteps,
  writeSecretSteps,
  type Db,
} from "../src/db";
import { setJournalSink } from "../src/journal";
import { describeSharedPglite, seed } from "./pglite-fixtures";

const NOW = Date.parse("2026-12-10T12:00:00Z");
const TOKEN = "chat-address-token";
const ADDRESS = `https://hooks.example.com/${TOKEN}`;
const ORIGIN = "https://paws.example.com";
const secretsDir = mkdtempSync(join(tmpdir(), "paws-alerts-"));
const journal: string[] = [];
let workspaceId = "";
let restoreJournal = () => {};

type Sent = { url: string; host: string | null; signed: boolean; body: Record<string, unknown> };
const receiver = { sent: [] as Sent[], status: 200, address: "8.8.8.8", onResolve: async () => {} };
const transport = {
  resolve: async () => {
    await receiver.onResolve();
    return [{ address: receiver.address, family: 4 }];
  },
  post: async (url: URL, init: RequestInit) => {
    const headers = new Headers(init.headers);
    receiver.sent.push({
      url: url.href,
      host: headers.get("host"),
      signed: headers.has("paws-webhook-signature"),
      body: JSON.parse(String(init.body)),
    });
    return new Response(`remote ${TOKEN}`, { status: receiver.status });
  },
};

beforeEach(() => {
  // Why: The limit on test messages outlives a repeated run of this file, so no name comes back.
  workspaceId = ulid();
  journal.length = 0;
  Object.assign(receiver, { sent: [], status: 200, address: "8.8.8.8", onResolve: async () => {} });
  restoreJournal = setJournalSink((line) => void journal.push(line));
});
afterEach(() => {
  restoreJournal();
  expect(journal.join("\n")).not.toContain(TOKEN);
});
afterAll(() => rmSync(secretsDir, { recursive: true, force: true }));

async function call(db: Db, method: string, body?: unknown, options: object = {}) {
  const request = new Request(`http://127.0.0.1:8787${ALERT_DESTINATIONS_PATH}`, {
    method,
    headers: { "x-paws-csrf": "csrf", "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const response = await handleAlertDestinationsRequest(request, {
    store: db,
    secretsDir,
    origin: ORIGIN,
    transport,
    csrfToken: "csrf",
    principal: { role: "admin", userId: null, workspaceId } as never,
    ...options,
  });
  const text = await response.text();
  expect(text).not.toContain(TOKEN);
  return { status: response.status, body: JSON.parse(text) };
}

const turnOn = (db: Db, service = "slack", url = ADDRESS) =>
  call(db, "PUT", { chat: { service, url, enabled: true } });

async function raise(db: Db, reached: number[]) {
  const monthlyMicros = 100_000_000;
  const detail = "Paid costs are $85.00 of the $100.00 monthly budget.";
  await db.run((q) =>
    saveCostBudgetSteps(q, { workspaceId, monthlyMicros, updatedBy: null, now: NOW }),
  );
  return db.transaction((q) =>
    recordCostBudgetLevelsSteps(q, {
      ...{ workspaceId, monthlyMicros, month: "2026-12", reached, detail, now: NOW },
    }),
  );
}

function sender(db: Db) {
  const clock = new FakeClock(NOW);
  const outbox = new OutboxDispatcher(db, clock);
  outbox.setTargetHandler(
    "alert",
    alertDeliverer({ store: db, secretsDir, origin: ORIGIN, transport }),
  );
  return async (rounds = 1) => {
    for (let round = 0; round < rounds; round++) {
      await outbox.tick();
      await outbox.idle();
      clock.advance(3_600_000);
    }
  };
}

describeSharedPglite((db) => {
  beforeEach(() =>
    seed(db(), (q) =>
      q.orm.insert(q.t.workspace).values({
        ...{ id: workspaceId, linearOrganizationId: null, name: "Acme <R&D>", createdAt: 0 },
      }),
    ),
  );

  test("nothing is sent until an admin turns a destination on", async () => {
    const send = sender(db());
    await raise(db(), [50]);
    await call(db(), "PUT", { chat: { service: "slack", url: ADDRESS, enabled: false } });
    await raise(db(), [50, 80]);
    await send();
    expect(receiver.sent).toEqual([]);
    expect((await call(db(), "GET")).body).toEqual({
      chat: { service: "slack", enabled: false, last: null },
    });
  });

  test("levels reached together send one plain Slack message, once", async () => {
    const send = sender(db());
    expect((await turnOn(db())).status).toBe(200);
    expect(await raise(db(), [50, 80])).toEqual([50, 80]);
    expect(await raise(db(), [50, 80])).toEqual([]);
    await send(2);
    expect(receiver.sent).toEqual([
      {
        url: `https://8.8.8.8/${TOKEN}`,
        host: "hooks.example.com",
        signed: false,
        body: {
          text: [
            "*Acme &lt;R&amp;D&gt;: 80% of the 2026-12 budget is used*",
            "Paid costs are $85.00 of the $100.00 monthly budget.",
            `<${ORIGIN}/dashboard/costs|Open Costs>`,
          ].join("\n"),
        },
      },
    ]);
    expect((await call(db(), "GET")).body.chat.last).toEqual({
      status: "sent",
      error: null,
      at: NOW,
    });
  });

  test("Discord and Teams get their own formats, and a Teams address keeps its query", async () => {
    const send = sender(db());
    await turnOn(db(), "discord");
    await raise(db(), [100]);
    await send();
    expect(receiver.sent[0]!.body).toEqual({
      content: [
        "**Acme \\<R&D\\>: 100% of the 2026-12 budget is used**",
        "Paid costs are $85.00 of the $100.00 monthly budget.",
        `<${ORIGIN}/dashboard/costs>`,
      ].join("\n"),
      allowed_mentions: { parse: [] },
    });
    await turnOn(db(), "teams", `${ADDRESS}?api-version=1&sig=${"s".repeat(600)}`);
    expect((await call(db(), "POST")).body).toEqual({ sent: true });
    const teams = receiver.sent[1]!;
    expect(new URL(teams.url).searchParams.get("sig")).toBe("s".repeat(600));
    expect(teams.body).toMatchObject({
      type: "message",
      attachments: [
        {
          contentType: "application/vnd.microsoft.card.adaptive",
          content: {
            type: "AdaptiveCard",
            body: [
              { inlines: [{ text: "Acme <R&D>: Test message" }] },
              { inlines: [{ text: "Budget alerts from Paws will arrive here." }] },
            ],
            actions: [{ type: "Action.OpenUrl", url: `${ORIGIN}/dashboard/costs` }],
          },
        },
      ],
    });
  });

  test("a failed message is tried again, and a deleted channel stops at the limit", async () => {
    const send = sender(db());
    await turnOn(db());
    receiver.status = 503;
    await raise(db(), [50]);
    await send();
    expect((await call(db(), "GET")).body.chat.last.status).toBe("retrying");
    receiver.status = 200;
    await send();
    expect((await call(db(), "GET")).body.chat.last.status).toBe("sent");
    receiver.sent = [];
    receiver.status = 404;
    await raise(db(), [50, 80]);
    await send(30);
    expect(receiver.sent).toHaveLength(25);
    expect((await call(db(), "GET")).body.chat.last).toMatchObject({
      status: "failed",
      error: "The chat service refused the message with status 404.",
    });
    // Why: One deleted channel must not mark Paws as unhealthy or show in other workspaces.
    expect(await db().run(deadOutboxCountSteps)).toBe(0);
    const since = { jobs: 0, testTimeouts: 0, deadOutbox: 0 };
    expect((await db().run((q) => alertFactsSteps(q, NOW, since))).deadOutbox).toEqual([]);
  });

  test("turning alerts off drops a waiting message, and removing the address forgets it", async () => {
    const send = sender(db());
    await turnOn(db());
    await raise(db(), [50]);
    await call(db(), "PUT", { chat: { service: "slack", enabled: false } });
    await send();
    expect(receiver.sent).toEqual([]);
    expect((await call(db(), "GET")).body.chat.last.status).toBe("skipped");
    expect((await call(db(), "PUT", { chat: null })).body.chat).toBeNull();
    expect((await call(db(), "POST")).status).toBe(409);
  });

  test("an address changed while a message is on its way gets the message instead", async () => {
    const send = sender(db());
    await turnOn(db());
    await raise(db(), [50]);
    receiver.onResolve = async () => {
      receiver.onResolve = async () => {};
      await turnOn(db(), "slack", `${ADDRESS}-new`);
    };
    await send(2);
    expect(receiver.sent.map((sent) => sent.url)).toEqual([`https://8.8.8.8/${TOKEN}-new`]);
  });

  test("another workspace's address, state and deliveries stay apart", async () => {
    const send = sender(db());
    await turnOn(db());
    await raise(db(), [50]);
    await send();
    const other = { principal: { role: "admin", userId: null, workspaceId: "workspace-other" } };
    expect((await call(db(), "GET", undefined, other)).body).toEqual({ chat: null });
    expect((await call(db(), "POST", undefined, other)).status).toBe(409);
  });

  test("removing works after another Paws process saved the address", async () => {
    const secrets = await useDatabaseSecrets(db(), secretsDir);
    try {
      await turnOn(db());
      for (const { name, version } of await db().run(secretVersionsSteps)) {
        const { value } = (await db().run((q) => readSecretSteps(q, name)))!;
        await db().run((q) => writeSecretSteps(q, name, value, version));
      }
      expect((await call(db(), "PUT", { chat: null })).body.chat).toBeNull();
    } finally {
      await secrets.close();
    }
  });

  test("the test button reports a refusal and a private address without the address", async () => {
    await turnOn(db());
    receiver.status = 403;
    expect(await call(db(), "POST")).toEqual({
      status: 422,
      body: { error: "The chat service refused the message with status 403." },
    });
    receiver.address = "10.0.0.8";
    expect((await call(db(), "POST")).status).toBe(422);
    expect(receiver.sent).toHaveLength(1);
    for (let tries = 0; tries < 4; tries++) await call(db(), "POST");
    expect((await call(db(), "POST")).status).toBe(429);
  });

  test("members, foreign requests and unusable addresses are refused", async () => {
    const member = { principal: { role: "member", userId: null, workspaceId } };
    for (const method of ["GET", "PUT", "POST"])
      expect((await call(db(), method, method === "GET" ? undefined : {}, member)).status).toBe(
        403,
      );
    expect((await call(db(), "PUT", { chat: null }, { csrfToken: "other" })).status).toBe(403);
    for (const url of ["http://hooks.example.com/a", "https://10.0.0.8/a", "nonsense", undefined])
      expect(
        (await call(db(), "PUT", { chat: { service: "slack", url, enabled: true } })).status,
      ).toBe(400);
    await turnOn(db());
    // Why: A saved Slack address does not work as a Discord one.
    expect((await call(db(), "PUT", { chat: { service: "discord", enabled: true } })).status).toBe(
      400,
    );
  });
});

import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ALERT_DESTINATIONS_PATH,
  alertDeliverer,
  handleAlertDestinationsRequest,
} from "../src/alert-destinations";
import {
  costExporter,
  monitoringExporter,
  runPluginCli,
  startInstalledPlugins,
} from "../src/plugin-packages";
import { FakeClock, ulid } from "../src/core";
import { useDatabaseSecrets } from "../src/credentials";
import {
  alertFactsSteps,
  deadOutboxCountSteps,
  deletePluginPackageSteps,
  usedAlertDestinationsSteps,
  OutboxDispatcher,
  readSecretSteps,
  recordCostBudgetLevelsSteps,
  saveCostBudgetSteps,
  secretVersionsSteps,
  writeSecretSteps,
  type Db,
} from "../src/db";
import { sendSmtp } from "../packages/plugin-alert-email/src/smtp";
import chatPlugin from "../packages/plugin-alert-chat/src";
import emailPlugin from "../packages/plugin-alert-email/src";
import type { ResolveAlertAdapter } from "../src/alert-destinations";

const adapters = { chat: chatPlugin().alerts!, email: emailPlugin().alerts! };
const resolve: ResolveAlertAdapter = async (kind) => adapters[kind];
import { setJournalSink } from "../src/journal";
import { fakeSmtp } from "./fake-smtp";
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
  ca: undefined as string | undefined,
  directPort: undefined as number | undefined,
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
    alertAdapter: resolve,
    csrfToken: "csrf",
    principal: { role: "admin", userId: null, workspaceId } as never,
    ...options,
  });
  const text = await response.text();
  expect(text).not.toContain(TOKEN);
  return { status: response.status, body: JSON.parse(text) };
}

// Why: The password is the token, so every check for a leaked address covers it too.
const LOGIN = { user: "paws@example.com", password: TOKEN };
let mail: Awaited<ReturnType<typeof fakeSmtp>>;
beforeAll(async () => {
  mail = await fakeSmtp(LOGIN);
  Object.assign(transport, { ca: mail.ca, directPort: mail.directPort });
});
afterAll(() => mail.close());
beforeEach(() =>
  Object.assign(mail.state, {
    ...{ mails: [], plainCommands: [], auth: "PLAIN LOGIN", starttls: true },
    ...{ silent: false, confirm: true, refuse: null, onMail: async () => {} },
  }),
);
const emailSettings = (changes: object = {}) => ({
  ...{ host: "localhost", port: mail.port, sender: "alerts@example.com", enabled: true },
  ...{ recipients: ["ana@example.com", "ben@example.com"], ...LOGIN, ...changes },
});
const turnOnEmail = (db: Db, changes: object = {}) =>
  call(db, "PUT", { email: emailSettings(changes) });
const testEmail = (db: Db) => call(db, "POST", { test: "email" });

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

function sender(db: Db, alertAdapter = resolve, clock = new FakeClock(NOW)) {
  const outbox = new OutboxDispatcher(db, clock);
  outbox.setTargetHandler(
    "alert",
    alertDeliverer({ store: db, secretsDir, origin: ORIGIN, transport, alertAdapter }),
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

  test("packed destinations keep the saved settings and pending row across a removal and restart", async () => {
    const store = db();
    const folder = join(secretsDir, "plugins", workspaceId);
    const start = () => startInstalledPlugins({ store, folder, off: false });
    const cli = (args: string[]) =>
      runPluginCli(
        args,
        () => {},
        console.error,
        async () => ({ store, close: async () => {}, secretsDir }),
      );
    const install = async (kind: string) => {
      const dist = join(folder, kind);
      expect(
        await cli([
          "pack",
          "--out",
          dist,
          join(import.meta.dir, "../packages/plugin-alert-" + kind),
        ]),
      ).toBe(0);
      expect(
        await cli(["install", join(dist, `pmdroid-paws-plugin-alert-${kind}-0.1.0.tgz`)]),
      ).toBe(0);
    };
    await Promise.all([turnOn(store), turnOnEmail(store)]);
    expect(await store.run(usedAlertDestinationsSteps)).toEqual(["chat", "email"]);
    await raise(store, [50]);
    expect(await raise(store, [50])).toEqual([]);
    const queued = () =>
      store.run(function* (q) {
        const o = q.t.outbox;
        return yield* q.all(
          q.orm
            .select({ key: o.idempotencyKey, id: o.id, payload: o.payload })
            .from(o)
            .orderBy(o.id),
        );
      });
    const rows = await queued();
    expect(rows).toHaveLength(2);
    expect(JSON.stringify(rows)).not.toContain(TOKEN);
    await install("chat");
    await install("email");
    const running = await start();
    expect(costExporter(running)).toBeNull();
    expect(monitoringExporter(running)).toBeNull();
    const options = { alertAdapter: running.alertAdapter };
    const ready = await call(store, "GET", undefined, options);
    expect(ready.body.adapters.chat.services).toHaveLength(3);
    expect(ready.body.adapters.email.fields).toHaveLength(6);
    receiver.onResolve = async () => {
      await store.run((q) => deletePluginPackageSteps(q, "@pmdroid/paws-plugin-alert-chat"));
    };
    const clock = new FakeClock(NOW);
    await sender(store, running.alertAdapter, clock)();
    expect(receiver.sent).toEqual([]);
    expect(mail.state.mails).toHaveLength(1);
    const missing = await call(store, "GET", undefined, options);
    expect(missing.body.adapters.chat).toBeNull();
    expect(missing.body.chat).toMatchObject({
      service: "slack",
      enabled: true,
      last: { status: "retrying" },
    });
    expect(missing.body.chat.last.error).toContain("Install");
    expect(missing.body.email.last.status).toBe("sent");
    expect((await call(store, "POST", { test: "chat" }, options)).status).toBe(422);
    await running.sync();
    receiver.onResolve = async () => {};
    await install("chat");
    const restarted = await start();
    await sender(store, restarted.alertAdapter, clock)(2);
    expect(receiver.sent).toHaveLength(1);
    expect(mail.state.mails).toHaveLength(1);
    expect(await queued()).toEqual(rows);
    expect((await call(store, "GET")).body.chat.last.status).toBe("sent");
    expect((await call(store, "GET")).body.email.last.status).toBe("sent");
  }, 30000);

  test("an admin can turn off a destination without its package and keep the saved address", async () => {
    await turnOn(db());
    await raise(db(), [50]);
    const absent = { alertAdapter: async () => null };
    const off = await call(db(), "PUT", { disable: "chat" }, absent);
    expect(off.body.chat.enabled).toBe(false);
    await sender(db(), absent.alertAdapter)();
    expect((await call(db(), "GET")).body.chat.last.status).toBe("skipped");
    expect(receiver.sent).toHaveLength(0);
    expect((await call(db(), "PUT", { chat: { service: "slack", enabled: true } })).status).toBe(
      200,
    );
    expect((await call(db(), "POST", { test: "chat" })).status).toBe(200);
    expect(receiver.sent).toHaveLength(1);
  });

  test("a replacement exporter cannot finish a delivery that began with the original package", async () => {
    await turnOn(db());
    await turnOnEmail(db());
    await raise(db(), [50]);
    const chat = adapters.chat;
    const email = adapters.email;
    if (chat.kind !== "chat" || email.kind !== "email") throw new Error("Missing fixture");
    let active = true;
    const messages: string[] = [];
    const fakeChat = {
      ...chat,
      format: (service: string, message: Parameters<typeof chat.format>[1]) => {
        messages.push(message.id);
        return chat.format(service, message);
      },
    };
    const fakeMail = {
      ...email,
      send: async (...[_, message, options]: Parameters<typeof email.send>) => {
        messages.push(message.id);
        expect(await options.beforeSend()).toBe(true);
        return { kind: "sent" as const };
      },
    };
    receiver.onResolve = async () => {
      active = false;
    };
    const send = sender(db(), async (kind) =>
      kind === "email" ? fakeMail : active ? fakeChat : chat,
    );
    await send();
    expect(messages).toHaveLength(2);
    expect(new Set(messages).size).toBe(2);
    expect(receiver.sent).toHaveLength(0);
    expect((await call(db(), "GET")).body.email.last.status).toBe("sent");
    await send();
    expect(receiver.sent).toHaveLength(1);
    expect(messages).toHaveLength(2);
  });

  test("nothing is sent until an admin turns a destination on", async () => {
    const send = sender(db());
    await raise(db(), [50]);
    await call(db(), "PUT", { chat: { service: "slack", url: ADDRESS, enabled: false } });
    await raise(db(), [50, 80]);
    await send();
    expect(receiver.sent).toEqual([]);
    expect((await call(db(), "GET")).body).toMatchObject({
      chat: { service: "slack", enabled: false, last: null },
      email: null,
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
    expect((await call(db(), "POST", { test: "chat" })).body).toEqual({ sent: true });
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
    expect((await call(db(), "POST", { test: "chat" })).status).toBe(422);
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
    expect((await call(db(), "GET", undefined, other)).body).toMatchObject({
      chat: null,
      email: null,
    });
    expect((await call(db(), "POST", { test: "chat" }, other)).status).toBe(422);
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
    expect(await call(db(), "POST", { test: "chat" })).toEqual({
      status: 422,
      body: { error: "The chat service refused the message with status 403." },
    });
    receiver.address = "10.0.0.8";
    expect((await call(db(), "POST", { test: "chat" })).status).toBe(422);
    expect(receiver.sent).toHaveLength(1);
    for (let tries = 0; tries < 4; tries++) await call(db(), "POST", { test: "chat" });
    expect((await call(db(), "POST", { test: "chat" })).status).toBe(429);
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

  test("an email reaches every recipient over TLS with the amount, the budget and the link", async () => {
    const send = sender(db());
    expect((await turnOnEmail(db())).body).toMatchObject({
      chat: null,
      email: {
        ...{ host: "localhost", port: mail.port, user: LOGIN.user, sender: "alerts@example.com" },
        ...{ recipients: ["ana@example.com", "ben@example.com"], enabled: true, last: null },
      },
    });
    await raise(db(), [50, 80]);
    await send(2);
    expect(mail.state.plainCommands).toEqual(["EHLO [127.0.0.1]", "STARTTLS"]);
    expect(mail.state.mails).toHaveLength(1);
    const [{ from, to, data }] = mail.state.mails as [(typeof mail.state.mails)[0]];
    expect([from, ...to]).toEqual([
      "<alerts@example.com>",
      "<ana@example.com>",
      "<ben@example.com>",
    ]);
    const [head, body] = data.split("\r\n\r\n") as [string, string];
    const words = [...head.matchAll(/=\?UTF-8\?B\?([^?]+)\?=/g)];
    expect(words.map((word) => Buffer.from(word[1]!, "base64").toString()).join("")).toBe(
      "Acme <R&D>: 80% of the 2026-12 budget is used",
    );
    expect(head).toContain("To: ana@example.com,\r\n ben@example.com");
    expect(head).toMatch(new RegExp(`^Message-ID: <paws-${workspaceId}-\\d+@example\\.com>$`, "m"));
    expect(Buffer.from(body, "base64").toString()).toBe(
      [
        "80% of the 2026-12 budget is used",
        "",
        "Paid costs are $85.00 of the $100.00 monthly budget.",
        "",
        `Open Costs: ${ORIGIN}/dashboard/costs`,
        "",
      ].join("\r\n"),
    );
    expect((await call(db(), "GET")).body.email.last.status).toBe("sent");
    expect(receiver.sent).toEqual([]);
  });

  test("a server that starts with TLS or only knows LOGIN gets the test email", async () => {
    mail.state.auth = "LOGIN";
    await turnOnEmail(db(), { port: mail.directPort });
    expect((await testEmail(db())).body).toEqual({ sent: true });
    expect(mail.state.mails).toHaveLength(1);
    expect(mail.state.plainCommands).toEqual([]);
  });

  test("a private mail server is refused in a Paws with more than one workspace", async () => {
    await turnOnEmail(db());
    await seed(db(), (q) =>
      q.orm.insert(q.t.workspace).values({
        ...{ id: "workspace-other", linearOrganizationId: null, name: "Other", createdAt: 0 },
      }),
    );
    for (const host of ["localhost", "127.0.0.1"]) {
      await turnOnEmail(db(), { host });
      expect(await testEmail(db())).toEqual({
        status: 422,
        body: { error: "The mail server could not be reached at a public address." },
      });
    }
    expect(mail.state.plainCommands).toEqual([]);
    expect(mail.state.mails).toEqual([]);
  });

  test("an unusable mail setting names its field and not its value", async () => {
    for (const [changes, words] of [
      [{ host: "smtp.example.com:587" }, "without a port"],
      [{ port: 70_000 }, "a port from 1 to 65535"],
      [{ sender: "paws@localhost" }, "the sender as an email address"],
      [{ recipients: ["Ana <ana@example.com>"] }, "email addresses to send to"],
    ] as const) {
      const { status, body } = await turnOnEmail(db(), changes);
      expect(status).toBe(400);
      expect(body.error).toContain(words);
    }
    expect((await call(db(), "GET")).body.email).toBeNull();
  });

  test("chat and email are sent, changed and removed apart from each other", async () => {
    const send = sender(db());
    await turnOn(db());
    await turnOnEmail(db());
    receiver.status = 404;
    await raise(db(), [100]);
    await send();
    expect(mail.state.mails).toHaveLength(1);
    const { body } = await call(db(), "PUT", { chat: null });
    expect([body.chat, body.email.enabled, body.email.last.status]).toEqual([null, true, "sent"]);
    expect((await call(db(), "PUT", { email: null })).body).toMatchObject({
      chat: null,
      email: null,
    });
    expect((await testEmail(db())).status).toBe(422);
  });

  test("a wrong password stops at the limit and shows the error without the server's words", async () => {
    const send = sender(db());
    await turnOnEmail(db(), { password: `${TOKEN}-old` });
    await raise(db(), [50]);
    await send(30);
    expect((await call(db(), "GET")).body.email.last).toEqual({
      status: "failed",
      error: "The mail server refused the user name or password (code 535).",
      at: NOW,
    });
    expect(mail.state.mails).toEqual([]);
    expect(await db().run(deadOutboxCountSteps)).toBe(0);
  });

  test("the password never leaves without a verified TLS connection", async () => {
    const refusals = [
      [{ starttls: false }, {}, "The mail server doesn't offer TLS (code 530)."],
      [{}, { host: "127.0.0.1" }, "The mail server could not be reached over TLS."],
    ] as const;
    for (const [state, changes, error] of refusals) {
      Object.assign(mail.state, state);
      await turnOnEmail(db(), changes);
      expect((await testEmail(db())).body).toEqual({ error });
      Object.assign(mail.state, { starttls: true });
    }
    transport.ca = undefined;
    await turnOnEmail(db());
    expect((await testEmail(db())).status).toBe(422);
    transport.ca = mail.ca;
    expect(mail.state.plainCommands.filter((line) => /AUTH|MAIL/.test(line))).toEqual([]);
    expect(mail.state.mails).toEqual([]);
  });

  test("waiting for the package preserves three tries and the same Message-ID across restart", async () => {
    const clock = new FakeClock(NOW);
    const send = sender(db(), resolve, clock);
    mail.state.confirm = false;
    await turnOnEmail(db());
    await raise(db(), [50]);
    await sender(db(), async () => null, clock)(4);
    await send();
    await sender(db(), resolve, clock)(30);
    expect(mail.state.mails).toHaveLength(3);
    const ids = mail.state.mails.map((m) => m.data.match(/^Message-ID: <([^>]+)>/m)?.[1]);
    expect(ids[0]).toStartWith(`paws-${workspaceId}-`);
    expect(new Set(ids).size).toBe(1);
    expect((await call(db(), "GET")).body.email.last).toMatchObject({
      status: "failed",
      error: "The mail server took the email but didn't confirm it.",
    });
  });

  test("a silent mail server is given up when the delivery ends", async () => {
    mail.state.silent = true;
    const message = { from: "a@example.com", to: ["b@example.com"], data: "" };
    const ended = sendSmtp({ ...LOGIN, host: "localhost", port: mail.port }, message, {
      signal: AbortSignal.abort(new Error("ended")),
    });
    await expect(ended).rejects.toThrow("ended");
    for (const port of [mail.port, mail.directPort]) {
      const signal = AbortSignal.timeout(50);
      const server = { ...LOGIN, host: "localhost", port };
      await expect(
        sendSmtp(server, message, { ca: mail.ca, directPort: mail.directPort, signal }),
      ).rejects.toThrow("could not be reached");
    }
  });

  test("a refused recipient doesn't keep the email from the others", async () => {
    mail.state.refuse = /^RCPT TO:<ben/;
    await turnOnEmail(db());
    expect(await testEmail(db())).toEqual({
      status: 422,
      body: { error: "The email went out, but the mail server refused 1 of the recipients." },
    });
    expect(mail.state.mails.map((sent) => sent.to)).toEqual([["<ana@example.com>"]]);
    const send = sender(db());
    await raise(db(), [50]);
    await send(3);
    expect(mail.state.mails).toHaveLength(2);
    expect((await call(db(), "GET")).body.email.last).toMatchObject({
      status: "failed",
      error: "The email went out, but the mail server refused 1 of the recipients.",
    });
    mail.state.refuse = /^RCPT/;
    expect((await testEmail(db())).body.error).toBe(
      "The mail server refused a recipient (code 550).",
    );
    expect(mail.state.mails).toHaveLength(2);
  });

  test("a mail server changed while an email is on its way gets the email instead", async () => {
    const send = sender(db());
    await turnOnEmail(db());
    await raise(db(), [50]);
    mail.state.onMail = async () => {
      mail.state.onMail = async () => {};
      await turnOnEmail(db(), { recipients: ["cleo@example.com"] });
    };
    await send(2);
    expect(mail.state.mails.map((sent) => sent.to)).toEqual([["<cleo@example.com>"]]);
  });

  test("turning email off during SMTP delivery prevents submission", async () => {
    await turnOnEmail(db());
    await raise(db(), [50]);
    mail.state.onMail = async () => {
      await call(db(), "PUT", { disable: "email" });
    };
    await sender(db())(2);
    expect(mail.state.mails).toEqual([]);
    expect((await call(db(), "GET")).body.email.last.status).toBe("skipped");
  });

  test("a saved password is only kept for the same server and user", async () => {
    await turnOnEmail(db());
    const without = (changes: object) => turnOnEmail(db(), { password: undefined, ...changes });
    expect((await without({ recipients: ["ana@example.com"] })).status).toBe(200);
    expect((await testEmail(db())).status).toBe(200);
    for (const changes of [{ host: "other.example.com" }, { port: 26 }, { user: "eve" }])
      expect((await without(changes)).status).toBe(400);
    for (const changes of [
      { sender: "a@example.com>\r\nRCPT TO:<eve@example.com" },
      { recipients: [] },
      { recipients: ["ana"] },
      { host: "mail example" },
    ])
      expect((await turnOnEmail(db(), changes)).status).toBe(400);
  });
});

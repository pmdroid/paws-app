import { createHmac } from "node:crypto";
import { gitHubHost } from "./github-host";
import { expect, test } from "bun:test";
import { GITHUB_APP_RECORD } from "../src/config";
import { createNetworkSetup, startWebhookServer } from "../src/server";
import { inspectNetwork } from "../src/server/network-inspect";
import {
  advanceGithubConnectionSteps,
  ensureGithubConnectionSteps,
  openLocalWorkspace,
  writeSecretSteps,
} from "../src/db";
import { tempStore } from "./pglite";
import { startPaws } from "../src/index";
import { migratedHome } from "./helpers";
import { localEnv, openLocalPaws } from "./local-paws";

const endpoint = "/api/settings/network-setup";
const status = {
  BackendState: "Running",
  Self: { DNSName: "paws.sample.ts.net.", TailscaleIPs: ["100.64.0.2"] },
  Peer: { foo: "do not disclose" },
};
const answer = (body: unknown) => ({ code: 0, stdout: JSON.stringify(body), stderr: "" });
test("the read-only network probe inspects just this host and preserves existing routes", async () => {
  const calls: string[] = [];
  const state = await inspectNetwork(async (binary, args) => {
    calls.push([binary, ...args].join(" "));
    return answer(args[0] === "status" ? status : { TCP: { "443": { HTTPS: true } } });
  });
  expect(calls).toEqual(["tailscale status --json", "tailscale funnel status --json"]);
  expect(state.name).toBe("paws.sample.ts.net");
  expect(state.funnel).toBe("occupied");
  expect(JSON.stringify(state)).not.toContain("do not disclose");
  expect(
    (await inspectNetwork(async () => answer({ BackendState: "NeedsLogin" }))).message,
  ).toContain("Sign in");
  expect(
    (
      await inspectNetwork(async () =>
        answer({ ...status, CurrentTailnet: { MagicDNSEnabled: false } }),
      )
    ).name,
  ).toBeNull();
});
test("only approved receivers can verify delivery on the dedicated port", async () => {
  const approved = "/webhooks/issues/example";
  const seen: string[] = [];
  const server = startWebhookServer(
    0,
    {
      webhooks: () => true,
      issueIntake: {
        handleWebhook: async (_id, request) =>
          new Response(null, { status: request.headers.has("x-fixture-verified") ? 200 : 401 }),
      },
      eventWebhook: async () => new Response(null, { status: 200 }),
    },
    {
      permits: (path) => path === approved,
      received: async (path) => {
        seen.push(path);
      },
    },
  );
  try {
    const send = (path: string, headers: Record<string, string> = {}) =>
      fetch("http://127.0.0.1:" + server.port + path, { method: "POST", headers });
    for (const path of [
      "/dashboard",
      "/api/setup",
      "/webhooks/events/w/source",
      "/webhooks/issues/other",
      "/auth/github/callback",
    ])
      expect((await send(path)).status).toBe(404);
    expect((await send(approved)).status).toBe(401);
    expect(seen).toEqual([]);
    expect((await send(approved, { "x-fixture-verified": "1" })).status).toBe(200);
    expect(seen).toEqual([approved]);
  } finally {
    await server.stop();
  }
});
test("webhook settings survive restart, isolate routes and invalidate verification on rotation", async () => {
  const { db, close } = await tempStore();
  try {
    await openLocalWorkspace(db, { workspaceId: "one", userId: "owner", now: 1 });
    const boot = (free = true, managed = false) =>
      createNetworkSetup({
        store: db,
        deployment: managed ? { PAWS_WEBHOOKS: "0" } : {},
        validate: () => undefined,
        shared: false,
        canListen: async () => free,
      });
    const first = await boot();
    const request = (expectedRevision: number, origin: string | null) =>
      new Request("http://127.0.0.1:8787" + endpoint, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          expectedRevision,
          change: {
            kind: "delivery",
            delivery: origin ? { method: "custom", origin, host: true, tracker: true } : null,
          },
        }),
      });
    const read = () => new Request("http://127.0.0.1:8787" + endpoint);
    for (const url of [
      "http://insecure.com",
      "https://site.test/path",
      "https://user@site.test",
      "https://127.0.0.1",
    ])
      expect((await first.handler(request(0, url), "one", true, null)).status).toBe(400);
    const origin = "https://events.example.com";
    expect((await first.handler(request(0, origin), "one", true, null)).status).toBe(200);
    expect((await first.handler(request(0, origin), "one", true, null)).status).toBe(409);
    expect((await first.handler(read(), "two", true, null)).status).toBe(403);
    const active = await boot();
    const path = "/webhooks/github";
    expect(active.source.PAWS_WEBHOOK_URL).toBe(origin);
    expect(active.policy?.permits(path)).toBe(true);
    expect(active.policy?.permits("/webhooks/issues/linear")).toBe(true);
    expect(active.policy?.permits("/webhooks/issues/another")).toBe(false);
    await db.run((q) => writeSecretSteps(q, GITHUB_APP_RECORD, "fixture", null));

    const facts = async () =>
      (await (await active.handler(read(), "one", true, null)).json()) as {
        routes: { verifiedAt: number | null }[];
      };
    const host = gitHubHost("synthetic-webhook", { accept: async () => undefined });
    const listener = startWebhookServer(0, { codeHost: host, webhooks: () => true }, active.policy);
    try {
      const send = (secret: string) =>
        fetch("http://127.0.0.1:" + listener.port + path, {
          method: "POST",
          body: "{}",
          headers: {
            "x-hub-signature-256":
              "sha256=" + createHmac("sha256", secret).update("{}").digest("hex"),
            "x-github-delivery": "sample-123",
            "x-github-event": "ping",
          },
        });
      expect((await send("wrong")).status).toBe(401);
      expect((await facts()).routes.map((row) => !!row.verifiedAt)).toEqual([false, false]);
      expect((await send("synthetic-webhook")).status).toBe(200);
      expect(await active.verifyHostDelivery?.("one")).toBe(true);
      expect(await active.verifyHostDelivery?.("two")).toBe(false);
      const accepted = await facts();
      expect(accepted.routes.map((row) => !!row.verifiedAt)).toEqual([true, false]);
      expect((await send("synthetic-webhook")).status).toBe(200);
      expect((await facts()).routes).toEqual(accepted.routes);
      const reboot = await boot();
      expect(await (await reboot.handler(read(), "one", true, null)).json()).toMatchObject({
        routes: accepted.routes,
      });
    } finally {
      await listener.stop();
    }
    await db.run((q) => writeSecretSteps(q, GITHUB_APP_RECORD, "rotated", 1));
    expect((await facts()).routes.map((row) => !!row.verifiedAt)).toEqual([false, false]);
    expect(await active.verifyHostDelivery?.("one")).toBe(false);
    const conflict = await boot(false);
    expect(conflict.policy?.permits(path)).toBe(false);
    expect(conflict.source.PAWS_WEBHOOK_URL).toBeUndefined();
    const explicit = await boot(true, true);
    expect(explicit.source.PAWS_WEBHOOK_URL).toBeUndefined();
    expect((await explicit.handler(request(1, null), "one", true, null)).status).toBe(403);
    expect((await active.handler(request(1, null), "one", true, null)).status).toBe(200);
    expect(active.policy?.permits(path)).toBe(false);
  } finally {
    await close();
  }
}, 30000);
test("the network route uses workspace CSRF and exposes no credential material", async () => {
  const app = await startPaws(localEnv(await migratedHome()));
  try {
    const local = await openLocalPaws(app.server);
    const read = await local.request(endpoint);
    expect(read.status).toBe(200);
    expect(await read.json()).toMatchObject({
      dashboard: local.origin,
      personal: true,
      revision: 0,
      delivery: null,
    });
    expect(
      (await local.request(endpoint, { method: "PUT", headers: { "x-paws-csrf": "bad" } })).status,
    ).toBe(403);
  } finally {
    await app.stop();
  }
}, 60000);

test("a Funnel plan never edits host routes and fails closed on host or route changes", async () => {
  const { db, close } = await tempStore();
  try {
    const calls: string[] = [];
    let dns = "paws.sample.ts.net";
    let occupied = true;
    const boot = () =>
      createNetworkSetup({
        store: db,
        deployment: {},
        validate: () => undefined,
        shared: false,
        canListen: async () => true,
        run: async (binary, args) => {
          calls.push([binary, ...args].join(" "));
          return answer(
            args[0] === "status"
              ? { ...status, Self: { ...status.Self, DNSName: dns } }
              : occupied
                ? { TCP: { "443": { HTTPS: true } } }
                : {},
          );
        },
      });
    const first = await boot();
    const request = () =>
      new Request("http://127.0.0.1:8787" + endpoint, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          expectedRevision: 0,
          change: {
            kind: "delivery",
            delivery: {
              method: "funnel",
              origin: "https://paws.sample.ts.net",
              host: true,
              tracker: false,
            },
          },
        }),
      });
    expect((await first.handler(request(), "one", true, null)).status).toBe(409);
    occupied = false;
    expect((await first.handler(request(), "one", true, null)).status).toBe(200);
    expect(first.policy).toBeUndefined();
    const restarted = await boot();
    expect(restarted.policy?.permits("/webhooks/github")).toBe(true);
    expect(restarted.policy?.permits("/webhooks/issues/linear")).toBe(false);
    dns = "other.sample.ts.net";
    expect((await boot()).policy?.permits("/webhooks/github")).toBe(false);
    expect(new Set(calls)).toEqual(
      new Set(["tailscale status --json", "tailscale funnel status --json"]),
    );
  } finally {
    await close();
  }
}, 30000);

test("signed host proof is restricted to the effective listener, installation, workspace and origin", async () => {
  const { db, close } = await tempStore();
  try {
    await openLocalWorkspace(db, { workspaceId: "one", userId: "owner", now: 1 });
    await db.run((q) => writeSecretSteps(q, GITHUB_APP_RECORD, "fixture", null));
    const boot = (address?: string, port?: string, shared = false) =>
      createNetworkSetup({
        store: db,
        shared,
        deployment: {
          ...(address ? { PAWS_WEBHOOK_URL: address } : {}),
          ...(port ? { PAWS_WEBHOOK_PORT: port } : {}),
        },
        validate: () => undefined,
      });
    const path = "/webhooks/github";
    const host = gitHubHost("synthetic-key", { accept: async () => undefined });
    const receivers = { codeHost: host, webhooks: () => true };
    const origin = "https://hooks.example.test";
    const managed = await boot(origin, "8790");
    const body = JSON.stringify({ installation: { id: 17 } });
    let id = 0;
    async function post(setup: typeof managed, listener: "dashboard" | "dedicated") {
      const server = startWebhookServer(0, setup.watch(receivers, listener));
      try {
        const response = await fetch("http://127.0.0.1:" + server.port + path, {
          method: "POST",
          body,
          headers: {
            "x-hub-signature-256":
              "sha256=" + createHmac("sha256", "synthetic-key").update(body).digest("hex"),
            "x-github-delivery": "example-" + ++id,
            "x-github-event": "ping",
          },
        });
        expect(response.status).toBe(200);
      } finally {
        await server.stop();
      }
    }
    await post(managed, "dashboard");
    expect(await managed.verifyHostDelivery("one")).toBe(false);
    const shared = await boot(origin, "8790", true);
    await post(shared, "dedicated");
    expect(await shared.verifyHostDelivery("one")).toBe(false);
    const binding = {
      id: "conn-a",
      workspaceId: "one",
      account: null,
      repositories: [],
      generation: 1,
      details: { installationId: "17" },
    };
    const connected = {
      ...host,
      context: {
        ...host.context,
        connections: { ...host.context.connections, list: async () => [binding] },
      },
    };
    receivers.codeHost = connected;
    await post(shared, "dedicated");
    expect(await shared.verifyHostDelivery("one")).toBe(true);
    expect(await shared.verifyHostDelivery("two")).toBe(false);
    expect(await (await boot("https://other.example.test", "8790")).verifyHostDelivery("one")).toBe(
      false,
    );
    expect(await (await boot()).verifyHostDelivery("one")).toBe(false);
    const dashboard = await boot(origin);
    expect(await dashboard.verifyHostDelivery("one")).toBe(false);
    await post(dashboard, "dashboard");
    expect(await dashboard.verifyHostDelivery("one")).toBe(true);
    expect(await managed.verifyHostDelivery("one")).toBe(false);
    await db.transaction(function* (q) {
      yield* ensureGithubConnectionSteps(q, "one");
      yield* advanceGithubConnectionSteps(q, {
        workspaceId: "one",
        expectedGeneration: 0,
        secretId: "fixture",
        actorId: null,
        installationId: "18",
        repositories: [],
      });
    });
    expect(await dashboard.verifyHostDelivery("one")).toBe(false);
  } finally {
    await close();
  }
}, 30000);

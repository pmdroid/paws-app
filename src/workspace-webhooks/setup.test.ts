import { expect, test } from "bun:test";
import { createHmac, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ulid } from "../core";
import {
  enqueueWorkspaceWebhookSteps,
  listOutbox,
  putWorkspaceUser,
  syncWorkspaceMember,
  workspaceWebhooksSteps,
  type WebhookEnvelope,
} from "../db";
import { startDashboardFixture } from "../../test/dashboard-fixture";
import { tempStore } from "../../test/pglite";
import { seed } from "../../test/pglite-fixtures";
import { openWebhookSecret } from "./admin";
import { workspaceWebhookDeliverer } from "./delivery";
import {
  manageWebhookSetup,
  redeemWebhookSetup,
  webhookSetupViewSteps,
  WEBHOOK_SETUP_REDEEM_PATH,
  WEBHOOK_SETUP_SETTINGS_PATH,
} from "./setup";
import type { DeliveryTransport } from "./transport";

const PROJECT = "40000000-0000-0000-0000-000000000001";
const URL = "https://hoot.example.com/webhooks/paws/opaque-handle";
const SECRET = "a".repeat(64);
const EVENTS = ["question.opened", "pull_request.ready"];

async function fixture() {
  const { db: store, close } = await tempStore();
  const secretsDir = mkdtempSync(join(tmpdir(), "paws-hook-setup-"));
  let clock = Date.now();
  const workspaceId = ulid();
  const userId = ulid();
  const org = randomUUID();
  await seed(
    store,
    (q) =>
      q.orm
        .insert(q.t.workspace)
        .values({ id: workspaceId, linearOrganizationId: org, name: "Fake", createdAt: clock }),
    (q) =>
      q.orm
        .insert(q.t.linearProjectTeam)
        .values({ workspaceId, projectId: PROJECT, teamId: "team", seenAt: 1 }),
  );
  await putWorkspaceUser(store, {
    id: userId,
    name: "Setup owner",
    email: "operator@example.test",
    linearUserId: userId,
  });
  const setActive = (active: boolean) =>
    syncWorkspaceMember(store, {
      workspaceId,
      userId,
      active,
      role: "admin",
      teamIds: [],
      now: clock,
    });
  await setActive(true);
  const options = { store, secretsDir, now: () => clock };
  const principal = {
    workspaceId,
    userId,
    role: "admin" as const,
    authenticatedAt: clock,
    teamIds: [],
  };
  const manage = (method: string, body?: unknown) =>
    manageWebhookSetup(
      new Request(`https://paws.example.test${WEBHOOK_SETUP_SETTINGS_PATH}`, {
        method,
        headers: { "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
      { ...options, principal },
    );
  const mint = async (callbackOrigin?: string, projectId: string | null = PROJECT) => {
    const response = await manage("POST", { projectId, events: EVENTS, callbackOrigin });
    expect(response.status).toBe(201);
    const body = (await response.json()) as { token: string; expiresAt: number };
    expect(body.token).toMatch(/^paws-whs1\./);
    return body.token;
  };
  const redeem = async (
    token: string,
    transport: DeliveryTransport,
    body: { url: string; secret: string; expectedProjectId?: string | null } = {
      url: URL,
      secret: SECRET,
    },
  ) =>
    (await redeemWebhookSetup(
      new Request(`https://paws.example.test${WEBHOOK_SETUP_REDEEM_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      }),
      { ...options, transport, clientIp: workspaceId },
    ))!;
  return {
    store,
    org,
    workspaceId,
    manage,
    mint,
    redeem,
    setActive,
    secretsDir,
    rows: () => store.run((q) => workspaceWebhooksSteps(q, workspaceId)),
    status: () => store.run((q) => webhookSetupViewSteps(q, workspaceId, clock)),
    expire: () => {
      clock += 11 * 60_000;
    },
    close: async () => {
      await close();
      rmSync(secretsDir, { force: true, recursive: true });
    },
  };
}

function callback(post: (headers: Headers) => Promise<Response>): DeliveryTransport {
  return {
    resolve: async () => [{ address: "8.8.8.8", family: 4 }],
    post: async (url, init) => {
      expect(url.hostname).toBe("8.8.8.8");
      const headers = new Headers(init.headers);
      expect(headers.get("host")).toBe("hoot.example.com");
      expect(headers.get("paws-webhook-signature")).toBe(
        "v1=" +
          createHmac("sha256", SECRET)
            .update(
              `${headers.get("paws-webhook-timestamp")}.${headers.get("paws-webhook-id")}.${String(init.body)}`,
            )
            .digest("hex"),
      );
      expect(JSON.parse(String(init.body))).toMatchObject({ type: "webhook.test" });
      expect(init.redirect).toBe("error");
      return post(headers);
    },
  };
}

const accept = (headers: Headers) =>
  new Response(null, {
    status: 204,
    headers: { "paws-webhook-challenge": headers.get("paws-webhook-challenge")! },
  });

test("signed callback challenge alone activates the exact scoped generic subscription once", async () => {
  const f = await fixture();
  try {
    const token = await f.mint("https://hoot.example.com");
    expect(await f.status()).toMatchObject({ state: "issued", events: EVENTS, projectId: PROJECT });
    expect(JSON.stringify(await f.status())).not.toContain(token);
    expect((await f.manage("POST", { projectId: PROJECT, events: EVENTS })).status).toBe(409);
    const entered = Promise.withResolvers<void>();
    const result = Promise.withResolvers<Response>();
    let header: Headers | undefined;
    let calls = 0;
    const transport = callback(async (headers) => {
      calls++;
      header = headers;
      entered.resolve();
      return result.promise;
    });

    expect(
      (
        await f.redeem(token, transport, {
          url: "https://another.example.com/callback",
          secret: SECRET,
        })
      ).status,
    ).toBe(403);
    expect(
      (await f.redeem(token, transport, { url: URL, secret: SECRET, expectedProjectId: "wrong" }))
        .status,
    ).toBe(403);
    expect(
      (await f.redeem(token, transport, { url: URL, secret: SECRET, expectedProjectId: null }))
        .status,
    ).toBe(403);
    expect(await f.rows()).toEqual([]);
    const first = f.redeem(token, transport, {
      url: URL,
      secret: SECRET,
      expectedProjectId: PROJECT,
    });
    await Promise.race([
      entered.promise,
      first.then((early) => {
        throw new Error(`Callback was not reached: ${early.status}`);
      }),
    ]);
    try {
      const drafts = await f.rows();
      expect(drafts).toHaveLength(1);
      expect(drafts[0]).toMatchObject({
        enabled: false,
        verified: false,
        revision: 1,
        projectId: PROJECT,
        events: EVENTS,
      });
      expect(drafts[0]?.encryptedSecret).not.toContain(SECRET);
      expect(openWebhookSecret(f.secretsDir, f.workspaceId, drafts[0]!)).toBe(SECRET);
      expect(await f.status()).toMatchObject({ state: "pending" });
      expect((await f.redeem(token, transport)).status).toBe(409);
      expect((await f.redeem(token, transport, { url: URL, secret: "b".repeat(64) })).status).toBe(
        409,
      );
      expect(
        (await f.redeem(token, transport, { url: URL + "-other", secret: SECRET })).status,
      ).toBe(409);
    } finally {
      result.resolve(accept(header!));
    }
    const reply = await first;
    expect(reply.status).toBe(200);
    expect(reply.headers.get("cache-control")).toBe("no-store");
    const receipt = await reply.json();
    expect(receipt).toMatchObject({
      workspaceId: f.workspaceId,
      subscription: {
        url: URL,
        projectId: PROJECT,
        events: EVENTS,
        enabled: true,
        verified: true,
        revision: 2,
      },
    });
    expect(JSON.stringify(receipt)).not.toContain(SECRET);
    expect(await f.status()).toMatchObject({ state: "completed" });
    expect(await (await f.redeem(token, transport)).json()).toEqual(receipt);
    expect(calls).toBe(1);
    expect(await f.rows()).toHaveLength(1);
    expect((await f.manage("DELETE")).status).toBe(200);
    expect((await f.redeem(token, transport)).status).toBe(401);
    expect(await f.rows()).toHaveLength(1);
    const second = await f.mint();
    expect((await f.redeem(second, transport)).status).toBe(409);
    expect(calls).toBe(1);
  } finally {
    await f.close();
  }
});

test("an explicit workspace-wide setup delivers selected events across projects without widening old codes", async () => {
  const f = await fixture();
  try {
    const transport = callback(async (headers) => accept(headers));
    expect((await f.manage("POST", { events: EVENTS })).status).toBe(400);
    const legacyToken = await f.mint();
    const legacyResponse = await f.redeem(legacyToken, transport, {
      url: URL,
      secret: SECRET,
      expectedProjectId: PROJECT,
    });
    expect(legacyResponse.status).toBe(200);
    const legacy = (await f.rows()).find((row) => row.projectId === PROJECT);
    if (!legacy) throw new Error("The project-scoped subscription was not stored.");
    expect(await legacyResponse.json()).toMatchObject({
      subscription: { id: legacy.id, projectId: PROJECT },
    });
    expect((await f.manage("DELETE")).status).toBe(200);
    const token = await f.mint(undefined, null);
    expect(await f.status()).toMatchObject({ state: "issued", projectId: null });
    expect(
      (await f.redeem(token, transport, { url: URL, secret: SECRET, expectedProjectId: PROJECT }))
        .status,
    ).toBe(403);
    const redemption = await f.redeem(token, transport, {
      url: URL,
      secret: SECRET,
      expectedProjectId: null,
    });
    expect(redemption.status).toBe(200);
    const workspace = (await f.rows()).find((row) => row.projectId === null);
    if (!workspace) throw new Error("The workspace-wide subscription was not stored.");
    const receipt = await redemption.json();
    expect(receipt).toEqual({
      workspaceId: f.workspaceId,
      subscription: {
        id: workspace.id,
        url: URL,
        projectId: null,
        events: EVENTS,
        enabled: true,
        verified: true,
        revision: 2,
      },
    });
    expect(
      await (
        await f.redeem(token, transport, { url: URL, secret: SECRET, expectedProjectId: null })
      ).json(),
    ).toEqual(receipt);

    const secondProject = "40000000-0000-0000-0000-000000000002";
    await f.store.transaction(function* (q) {
      const { linearSession, workItem, question } = q.t;
      for (const [index, project] of [PROJECT, secondProject, null].entries()) {
        const n = index + 1;
        const issueId = `50000000-0000-0000-0000-00000000000${n}`;
        const id = `item-${n}`,
          questionId = `question-${n}`,
          sessionKey = `session-${n}`;
        yield* q.exec(
          q.orm.insert(linearSession).values({
            sessionId: sessionKey,
            issueId,
            organizationId: f.org,
            teamId: "team",
            createdAt: 1,
          }),
        );
        yield* q.exec(
          q.orm.insert(workItem).values({
            id,
            delegationId: `delegation-${n}`,
            sessionKey,
            title: "Synthetic issue",
            linearIdentifier: `EX-${n}`,
            linearIssueId: issueId,
            linearProjectId: project,
            state: "awaiting_input",
            branchName: `paws/ex-${n}`,
            position: n,
            createdAt: 1,
          }),
        );
        yield* q.exec(
          q.orm.insert(question).values({
            id: questionId,
            itemId: id,
            sessionId: sessionKey,
            body: "Synthetic question",
            status: "open",
            createdAt: 1,
          }),
        );
        yield* enqueueWorkspaceWebhookSteps(q, {
          type: "question.opened",
          itemId: id,
          questionId,
          now: n,
        });
      }
    });

    const sent: { id: string | null; project: string | null }[] = [];
    const deliver = workspaceWebhookDeliverer({
      store: f.store,
      secretsDir: f.secretsDir,
      origin: "https://paws.example.com",
      transport: {
        resolve: async () => [{ address: "8.8.8.8", family: 4 }],
        post: async (_url, init) => {
          const event = JSON.parse(String(init.body)) as WebhookEnvelope;
          sent.push({
            id: new Headers(init.headers).get("paws-webhook-subscription"),
            project: event.project_id,
          });
          return new Response(null, { status: 204 });
        },
      },
    });
    for (const row of await listOutbox(f.store)) {
      if (row.target === "webhook") {
        await deliver(row, { signal: AbortSignal.timeout(5000), isCurrent: async () => true });
      }
    }
    expect(sent.filter(({ id }) => id === legacy.id).map(({ project }) => project)).toEqual([
      PROJECT,
    ]);
    expect(sent.filter(({ id }) => id === workspace.id).map(({ project }) => project)).toEqual([
      PROJECT,
      secondProject,
      null,
    ]);
    expect(sent).toHaveLength(4);
  } finally {
    await f.close();
  }
});

test("private DNS, redirect, missing acknowledgement, and expiration never enable a subscription", async () => {
  const f = await fixture();
  try {
    expect((await f.manage("POST", { projectId: "unmapped", events: EVENTS })).status).toBe(400);
    expect((await f.manage("POST", { projectId: PROJECT, events: ["unknown"] })).status).toBe(400);
    const token = await f.mint();
    let calls = 0;
    const noNetwork = {
      post: async () => {
        calls++;
        return new Response(null, { status: 204 });
      },
    };
    expect(
      (await f.redeem(token, noNetwork, { url: "http://hoot.example.com/inside", secret: SECRET }))
        .status,
    ).toBe(400);
    expect(
      (
        await f.redeem(token, {
          ...noNetwork,
          resolve: async () => [{ address: "127.0.0.1", family: 4 }],
        })
      ).status,
    ).toBe(422);
    expect(calls).toBe(0);
    expect(
      (
        await f.redeem(
          token,
          callback(
            async (headers) =>
              new Response(null, {
                status: 302,
                headers: {
                  location: "https://another.example.com/",
                  "paws-webhook-challenge": headers.get("paws-webhook-challenge")!,
                },
              }),
          ),
        )
      ).status,
    ).toBe(422);
    expect(
      (
        await f.redeem(
          token,
          callback(async () => new Response(null, { status: 204 })),
        )
      ).status,
    ).toBe(422);
    const old = await f.rows();
    expect(old).toHaveLength(1);
    expect(old[0]).toMatchObject({ enabled: false, verified: false });
    f.expire();
    expect((await f.redeem(token, noNetwork)).status).toBe(401);
    expect(await f.status()).toBeNull();
    const next = await f.mint();
    expect(next).not.toBe(token);
    expect(await f.rows()).toEqual([]);
    expect(
      (
        await f.redeem(
          next,
          callback(async (headers) => accept(headers)),
        )
      ).status,
    ).toBe(200);
  } finally {
    await f.close();
  }
});

test("revoking the issuing admin while the callback is in flight prevents activation", async () => {
  const f = await fixture();
  try {
    const token = await f.mint();
    const reply = await f.redeem(
      token,
      callback(async (headers) => {
        await f.setActive(false);
        return accept(headers);
      }),
    );
    expect(reply.status).toBe(401);
    expect(await f.rows()).toEqual([expect.objectContaining({ enabled: false, verified: false })]);
  } finally {
    await f.close();
  }
});

test("the real HTTP routes require admin, CSRF and the scoped setup code rather than a user session", async () => {
  const workspaceId = ulid();
  const f = await startDashboardFixture({ workspaceId });
  try {
    await seed(f.db, (q) =>
      q.orm.insert(q.t.linearProjectTeam).values({
        workspaceId,
        projectId: PROJECT,
        teamId: "team",
        seenAt: 1,
      }),
    );
    const headers = { "content-type": "application/json", origin: f.origin };
    const url = f.origin + WEBHOOK_SETUP_SETTINGS_PATH;
    const mint = (cookie?: string, csrf?: string) =>
      fetch(url, {
        method: "POST",
        headers: {
          ...headers,
          ...(cookie ? { cookie } : {}),
          ...(csrf ? { "x-paws-csrf": csrf } : {}),
        },
        body: JSON.stringify({ projectId: PROJECT, events: EVENTS }),
      });
    expect((await mint()).status).toBe(401);
    expect((await mint(f.cookie, f.csrfToken)).status).toBe(403);
    expect((await mint(f.adminCookie)).status).toBe(403);
    const minted = await mint(f.adminCookie, f.adminCsrfToken);
    expect(minted.status).toBe(201);
    const { token } = (await minted.json()) as { token: string };
    const api = f.origin + WEBHOOK_SETUP_REDEEM_PATH;
    const forbidden = await fetch(api, { method: "POST", headers: { cookie: f.adminCookie } });
    expect(forbidden.status).toBe(401);
    expect(await forbidden.json()).toEqual({
      error: "Webhook setup code is missing, invalid, or expired.",
    });
    const result = await fetch(api, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ url: "https://127.0.0.1/private", secret: SECRET }),
    });
    expect(result.status).toBe(400);
    expect(await f.db.run((q) => workspaceWebhooksSteps(q, workspaceId))).toEqual([]);
  } finally {
    await f.close();
  }
});

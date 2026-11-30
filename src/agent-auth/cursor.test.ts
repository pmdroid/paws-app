import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tempStore } from "../../test/pglite";
import { seed } from "../../test/pglite-fixtures";
import {
  agentAccountOverviewSteps,
  agentAuthLoginSteps,
  agentCredentialCiphertextSteps,
  bindAgentAccountSteps,
  bindingAccountHealthSteps,
  createAgentAccountSteps,
} from "../db";
import { readAgentCredentialSteps } from "../credentials";
import { createAgentAuth, createCursorProvider, createGrokProvider, type Device } from "./index";
import { fakeCursorAuth, fakeXaiOAuth } from "./fake";

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function setup() {
  let time = 1_800_000_000_000;
  const now = () => time;
  const { db, close } = await tempStore();
  cleanup.push(close);
  const dir = mkdtempSync(join(tmpdir(), "cursor-auth-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const cursor = fakeCursorAuth(now);
  cleanup.push(cursor.close);
  const xai = fakeXaiOAuth(now);
  cleanup.push(xai.close);
  await seed(db, (q) =>
    q.orm
      .insert(q.t.workspace)
      .values({ id: "workspace", linearOrganizationId: "org", name: "Workspace", createdAt: time }),
  );
  await seed(
    db,
    (q) =>
      q.orm
        .insert(q.t.workspaceUser)
        .values({ id: "user", linearUserId: "user", name: "User", email: "user@test.invalid" }),
    (q) =>
      q.orm.insert(q.t.workspaceMember).values({
        workspaceId: "workspace",
        userId: "user",
        role: "owner",
        source: "manual",
        active: 1,
        checkedAt: time,
      }),
    (q) =>
      q.orm.insert(q.t.runner).values({
        id: "runner",
        workspaceId: "workspace",
        ownerUserId: "user",
        name: "Runner",
        status: "active",
        createdAt: time,
      }),
  );
  const account = await db.transaction((q) =>
    createAgentAccountSteps(q, {
      ownerUserId: "user",
      workspaceId: "workspace",
      agent: "grok",
      label: "Grok",
      now: time,
    }),
  );
  const auth = createAgentAuth({
    store: db,
    secretsDir: dir,
    providers: {
      grok: createGrokProvider(xai.issuer, now),
      cursor: createCursorProvider(cursor.backend, undefined, now),
    },
    now,
  });
  const file = async () => {
    const stored = await db.run((q) => readAgentCredentialSteps(q, dir, account.id));
    const files = JSON.parse(stored!.blob!) as { path: string; data: string }[];
    expect(files.map((entry) => entry.path)).toEqual([".grok/auth.json"]);
    return JSON.parse(Buffer.from(files[0]!.data, "base64").toString());
  };
  const signIn = async () => {
    await auth.device("workspace", account.id, true, "cursor");
    cursor.approve();
    time += 2000;
    expect(await auth.device("workspace", account.id, false)).toEqual({ state: "signed-in" });
  };
  const advance = (ms: number) => (time += ms);
  return { db, auth, cursor, xai, file, signIn, id: account.id, now, advance };
}

test("Sign in with Cursor opens the link with no code, polls until approved and stores the account as cursor", async () => {
  const s = await setup();
  const started = (await s.auth.device("workspace", s.id, true, "cursor")) as Device;
  expect(started).toMatchObject({ userCode: "", interval: 2, expiresAt: s.now() + 600_000 });
  const link = new URL(started.verificationUri);
  expect(link.origin + link.pathname).toBe("https://cursor.com/loginDeepControl");
  s.advance(2000);
  expect(await s.auth.device("workspace", s.id, false)).toEqual({ state: "pending" });
  const poll = s.cursor.calls[0]!;
  expect(poll.path).toBe("/auth/poll");
  expect(poll.client).toBe("cli");
  expect(Object.fromEntries(link.searchParams)).toEqual({
    challenge: createHash("sha256").update(poll.body.verifier!).digest("base64url"),
    uuid: poll.body.uuid!,
    mode: "login",
    redirectTarget: "cli",
    surface: "grok-build",
  });
  expect(poll.body.verifier).toHaveLength(43);
  s.cursor.approve();
  s.advance(2000);
  expect(await s.auth.device("workspace", s.id, false)).toEqual({ state: "signed-in" });
  expect(await s.db.run((q) => agentAuthLoginSteps(q, s.id))).toBe("cursor");
  const [overview] = await s.db.run((q) => agentAccountOverviewSteps(q, "workspace", s.now()));
  expect(overview).toMatchObject({ login: "cursor", credential: { refreshedAt: s.now() } });
  const auth = await s.file();
  const key = auth["cursor::session"].key as string;
  const stored = await s.db.run((q) => agentCredentialCiphertextSteps(q, s.id));
  expect(stored!.ciphertext).not.toContain(key);
  expect(auth).toEqual({
    "cursor::session": {
      key: expect.stringMatching(/^header\./),
      auth_mode: "oidc",
      create_time: new Date(s.now()).toISOString(),
      user_id: "auth0|user_42",
      email: null,
      coding_data_retention_opt_out: true,
      refresh_token: "cursor-refresh",
      expires_at: new Date(s.now() + 3_600_000).toISOString(),
      oidc_issuer: "https://cursor.com",
    },
  });
});

test("a Cursor sign-in nobody finishes expires and stores nothing", async () => {
  const s = await setup();
  await s.auth.device("workspace", s.id, true, "cursor");
  s.advance(600_000);
  expect(await s.auth.device("workspace", s.id, false)).toEqual({ state: "expired" });
  expect(await s.db.run((q) => agentCredentialCiphertextSteps(q, s.id))).toBeNull();
});

for (const [answer, status] of [
  ["refused", 403],
  ["session", 200],
  ["expired", 200],
] as const)
  test(`a Cursor sign-in answered ${answer} fails closed and stores nothing`, async () => {
    const s = await setup();
    await s.auth.device("workspace", s.id, true, "cursor");
    s.cursor.approve();
    if (answer === "refused") s.cursor.refuse(status);
    else s.cursor.answer(answer);
    s.advance(2000);
    expect(await s.auth.device("workspace", s.id, false)).toEqual({
      state: "failed",
      message: `Cursor sign-in failed (HTTP ${status})`,
    });
    s.cursor.answer("tokens");
    s.cursor.approve();
    s.advance(2000);
    expect(await s.auth.device("workspace", s.id, false)).toEqual({ state: "denied" });
    expect(await s.db.run((q) => agentCredentialCiphertextSteps(q, s.id))).toBeNull();
  });
for (const answer of ["logout", "expired"] as const)
  test(`refresh renews the Cursor key, and a refresh answered ${answer} signs the account out`, async () => {
    const s = await setup();
    await s.signIn();
    s.advance(3_000_000);
    await s.auth.tick();
    expect(s.cursor.calls.at(-1)).toEqual({
      path: "/oauth/token",
      body: { grant_type: "refresh_token", refresh_token: "cursor-refresh" },
      client: "cli",
    });
    expect((await s.file())["cursor::session"]).toMatchObject({
      refresh_token: "cursor-refresh",
      user_id: "auth0|user_42",
      expires_at: new Date(s.now() + 3_600_000).toISOString(),
    });
    s.cursor.answer(answer);
    s.advance(3_000_000);
    await s.auth.tick();
    const [overview] = await s.db.run((q) => agentAccountOverviewSteps(q, "workspace", s.now()));
    expect(overview!.credential).toBeNull();
  });

test("a Cursor account is not eligible for turns, and a Grok login on the same account is", async () => {
  const s = await setup();
  const binding = await s.db.transaction((q) =>
    bindAgentAccountSteps(q, {
      userId: "user",
      workspaceId: "workspace",
      accountId: s.id,
      runnerId: "runner",
      now: s.now(),
    }),
  );
  await s.signIn();
  expect(await s.db.run((q) => bindingAccountHealthSteps(q, binding.id))).toContainEqual(
    expect.objectContaining({ state: "auth_required", sourceId: "cursor-login" }),
  );
  await s.auth.device("workspace", s.id, true);
  s.xai.approve();
  s.advance(5000);
  expect(await s.auth.device("workspace", s.id, false)).toEqual({ state: "signed-in" });
  expect(await s.db.run((q) => agentAuthLoginSteps(q, s.id))).toBe("xai");
  expect(await s.db.run((q) => bindingAccountHealthSteps(q, binding.id))).toEqual([]);
  expect(Object.keys(await s.file())).toEqual([
    "https://auth.x.ai::b1a00492-073a-47ea-816f-4c329264a828",
  ]);
});

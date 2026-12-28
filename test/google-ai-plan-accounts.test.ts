import { TEST_AGENTS } from "./agent-facts";
import { createGoogleAiPlanProvider, createOpencodeProvider, ownAgent } from "./plugin-sources";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAccountManagement } from "../src/account-management";
import { createAgentAuth, createSignInFacts } from "../src/agent-auth";

import { writeAgentCredentialSteps } from "../src/credentials";
import { agentCredentialCiphertextSteps, postgresDb } from "../src/db";
import type { WorkspacePrincipal } from "../src/workspace";
import { tempStore } from "./pglite";
import { seed, withoutForeignKeys } from "./pglite-fixtures";

const NOW = 1_800_000_000_000;
const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
const as = (userId: string, role: WorkspacePrincipal["role"]): WorkspacePrincipal => ({
  workspaceId: "acme",
  userId,
  role,
  authenticatedAt: NOW,
  teamIds: [],
});

test("Google sign-in needs an admin's recorded acceptance and shows the Google email and method", async () => {
  const { db: plain, close } = await tempStore();
  const db = postgresDb(plain.orm, TEST_AGENTS, undefined, createSignInFacts(ownAgent));
  cleanup.push(close);
  const secretsDir = mkdtempSync(join(tmpdir(), "google-accounts-"));
  cleanup.push(() => rmSync(secretsDir, { recursive: true, force: true }));
  await withoutForeignKeys(db);
  await seed(db, (q) =>
    q.orm
      .insert(q.t.workspace)
      .values({ id: "acme", linearOrganizationId: "org", name: "acme", createdAt: NOW }),
  );
  const revoked: string[] = [];
  const real = createGoogleAiPlanProvider({}, () => NOW);
  const google = {
    ...real,
    finish: async () => ({
      access: "access-secret",
      refresh: "refresh-secret",
      expiresAt: NOW + 3_600_000,
      metadata: {
        email: "plan@test.invalid",
        sub: "sub",
        dpopKey: { kty: "EC" as const, crv: "P-256" as const, x: "x", y: "y", d: "d" },
      },
    }),
    revoke: async (token: string) => {
      revoked.push(token);
      if (token === "fail") throw new Error("revoke unavailable");
    },
  };
  const providers = [createOpencodeProvider(undefined, () => NOW, google)];
  const agentAuth = createAgentAuth({
    store: db,
    secretsDir,
    providers,
    now: () => NOW,
  });
  const api = createAccountManagement({
    store: db,
    secretsDir,
    now: () => NOW,
    providers,
    agentAuth,
  });
  const send = (principal: WorkspacePrincipal, method: string, path: string, body?: unknown) =>
    api(
      new Request(`http://127.0.0.1:8787/api/runners/agent-accounts${path}`, {
        method,
        ...(body === undefined
          ? {}
          : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
      }),
      principal,
    ).then(async (response) => ({
      status: response!.status,
      body: (await response!.json()) as Record<string, unknown>,
    }));
  const member = as("bea", "member");
  const admin = as("ada", "admin");
  const { id } = (await send(member, "POST", "", { agent: "opencode" })).body;
  const refused = await send(member, "POST", `/${id}/browser-sign-in`);
  expect(refused.status).toBe(409);
  expect(JSON.stringify(refused.body)).toContain("Unpaid Services Terms");
  expect((await send(member, "POST", `/${id}/notice`)).status).toBe(403);
  expect((await send(member, "POST", `/${id}/browser-sign-in`)).status).toBe(409);
  expect(await send(admin, "POST", `/${id}/notice`)).toEqual({
    status: 200,
    body: { ok: true, acceptedBy: "ada", acceptedAt: NOW },
  });
  const started = await send(member, "POST", `/${id}/browser-sign-in`);
  expect(String(started.body.url)).toStartWith("https://accounts.google.com/o/oauth2/v2/auth?");
  expect(
    await send(member, "PUT", `/${id}/browser-sign-in`, {
      address: "http://127.0.0.1:8085/oauth2callback?state=s&code=c",
    }),
  ).toEqual({ status: 200, body: { ok: true } });
  const { accounts } = (await send(member, "GET", "")).body as {
    accounts: Record<string, unknown>[];
  };
  expect(accounts[0]).toMatchObject({
    signIn: { id: "google-ai-plan", label: "Google AI plan" },
    email: "plan@test.invalid",
  });
  expect(JSON.stringify(accounts)).not.toContain("refresh-secret");
  expect(await send(member, "DELETE", `/${id}/credential`)).toEqual({
    status: 200,
    body: { ok: true },
  });
  expect(revoked).toEqual(["refresh-secret"]);
  expect((await db.run((q) => agentCredentialCiphertextSteps(q, String(id))))!.ciphertext).toBe("");
  const write = (files: { path: string; data: string }[], signInMethod: string) =>
    db.transaction(function* (q) {
      const stored = yield* agentCredentialCiphertextSteps(q, String(id));
      return yield* writeAgentCredentialSteps(q, secretsDir, {
        accountId: String(id),
        runnerId: null,
        version: (stored?.version ?? 0) + 1,
        blob: JSON.stringify(files),
        now: NOW,
        signInMethod,
      });
    });
  const sealed = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64");
  const googleFile = (data: string) => [{ path: ".paws/opencode-google-ai-plan.json", data }];
  await write(googleFile(Buffer.from("not json").toString("base64")), "google-ai-plan");
  const listed = (await send(member, "GET", "")).body as { accounts: Record<string, unknown>[] };
  expect(listed.accounts[0]).toMatchObject({
    signIn: { id: "google-ai-plan", label: "Google AI plan" },
  });
  expect(listed.accounts[0]!.email).toBeUndefined();
  await write([{ path: ".paws/api-key.json", data: sealed({ key: "k" }) }], "api-key");
  const switched = (await send(member, "GET", "")).body as { accounts: Record<string, unknown>[] };
  expect(switched.accounts[0]!.signIn).toBeUndefined();
  expect((await send(member, "DELETE", `/${id}/credential`)).status).toBe(200);
  expect(revoked).toEqual(["refresh-secret"]);
  await write(googleFile(sealed({ access: "a", refresh: "fail", metadata: {} })), "google-ai-plan");
  expect(await send(member, "DELETE", `/${id}/credential`)).toEqual({
    status: 200,
    body: { ok: true, revoked: false },
  });
  expect(revoked).toEqual(["refresh-secret"]);
  expect((await db.run((q) => agentCredentialCiphertextSteps(q, String(id))))!.ciphertext).toBe("");
  await write(googleFile(sealed({ access: "a", refresh: "kept", metadata: {} })), "google-ai-plan");
  const missing = createAgentAuth({ store: db, secretsDir, providers: [], now: () => NOW });
  expect(await missing.signOut("acme", String(id))).toBeInstanceOf(Error);
});

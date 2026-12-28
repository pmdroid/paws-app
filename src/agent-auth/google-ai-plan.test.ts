import {
  ownAgent,
  ownAgents,
  createOpencodeProvider,
  createGoogleAiPlanProvider,
} from "../../test/plugin-sources";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tempStore } from "../../test/pglite";
import { seed, withoutForeignKeys } from "../../test/pglite-fixtures";
import {
  acceptSignInNoticeSteps,
  agentAccountOverviewSteps,
  agentAuthFailureSteps,
  agentCredentialCiphertextSteps,
  createAgentAccountSteps,
  postgresDb,
} from "../db";
import { readAgentCredentialSteps } from "../credentials";
import { browserSignIns, createAgentAuth, createSignInFacts, runnerSignIn } from "./index";

import { fakeGoogleOAuth } from "./fake";
const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
async function setup() {
  let time = 1_800_000_000_000;
  const now = () => time;
  const { db: plain, close } = await tempStore();
  const db = postgresDb(plain.orm, undefined, undefined, createSignInFacts(ownAgent));
  cleanup.push(close);
  const dir = mkdtempSync(join(tmpdir(), "google-auth-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const fake = fakeGoogleOAuth(now);
  cleanup.push(fake.close);
  await withoutForeignKeys(db);
  await seed(db, (q) =>
    q.orm
      .insert(q.t.workspace)
      .values({ id: "w", linearOrganizationId: "org", name: "W", createdAt: time }),
  );
  const { id } = await db.transaction((q) =>
    createAgentAccountSteps(q, {
      ownerUserId: "user",
      workspaceId: "w",
      agent: "opencode",
      label: "Plan",
      now: time,
    }),
  );
  await db.transaction((q) =>
    acceptSignInNoticeSteps(q, { workspaceId: "w", accountId: id, userId: "user", now: time }, [
      ...browserSignIns(ownAgents()).keys(),
    ]),
  );
  const auth = createAgentAuth({
    store: db,
    secretsDir: dir,
    providers: [
      createOpencodeProvider(
        undefined,
        now,
        undefined,
        createGoogleAiPlanProvider(fake.endpoints, now),
      ),
    ],
    now,
  });
  const start = async () => {
    const url = new URL((await auth.browserStart("w", id))!.url);
    fake.options.nonce = url.searchParams.get("nonce")!;
    return url;
  };
  const paste = (state: string) =>
    auth.browserFinish("w", id, `http://127.0.0.1:8085/oauth2callback?state=${state}&code=c0de`);
  const stored = () => db.run((q) => agentCredentialCiphertextSteps(q, id));
  return { db, dir, fake, auth, id, start, paste, stored, advance: (ms: number) => (time += ms) };
}
test("the Google sign-in URL carries OpenCode's client, the quota scope, PKCE, state and nonce", async () => {
  const s = await setup();
  const url = await s.start();
  const params = Object.fromEntries(url.searchParams);
  expect(url.origin + url.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
  expect(params).toMatchObject({
    client_id: "680186431664-n77kagmc2shlutibutg718vdv027dpl1.apps.googleusercontent.com",
    redirect_uri: "http://127.0.0.1:8085/oauth2callback",
    response_type: "code",
    scope: "openid email profile https://www.googleapis.com/auth/generative-language.peruserquota",
    access_type: "offline",
    code_challenge_method: "S256",
  });
  expect(params.state!.length).toBeGreaterThan(20);
  expect(params.nonce!.length).toBeGreaterThan(20);
  expect(params.code_challenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(params.prompt).toBeUndefined();
  s.fake.options.refresh = false;
  await expect(s.paste(params.state!)).rejects.toThrow("no refresh token");
  expect(await s.stored()).toBeNull();
  expect((await s.start()).searchParams.get("prompt")).toBe("consent");
});
test("a wrong state, an expired flow or a missing quota scope stores nothing", async () => {
  const s = await setup();
  const state = (await s.start()).searchParams.get("state")!;
  await expect(s.paste("other")).rejects.toThrow("not from this sign-in");
  expect(s.fake.calls).toEqual([]);
  s.advance(600_001);
  await expect(s.paste(state)).rejects.toThrow("expired");
  const fresh = (await s.start()).searchParams.get("state")!;
  s.fake.options.scope = "openid email profile";
  await expect(s.paste(fresh)).rejects.toThrow("allowance");
  expect(await s.stored()).toBeNull();
  expect(readdirSync(s.dir).filter((name) => name.startsWith("agent-auth-browser"))).toEqual([]);
});
test("a pasted address with the wrong state can be corrected in the same flow", async () => {
  const s = await setup();
  const state = (await s.start()).searchParams.get("state")!;
  await expect(s.paste("wrong")).rejects.toThrow("not from this sign-in");
  expect(await s.paste(state)).toBe(true);
});
test("a valid paste stores the credential encrypted, refreshes with DPoP and signs out with revoke", async () => {
  const s = await setup();
  const state = (await s.start()).searchParams.get("state")!;
  expect(await s.paste(state)).toBe(true);
  const exchange = s.fake.calls[0]!;
  expect(exchange.form).toMatchObject({ grant_type: "authorization_code", code: "c0de" });
  const header = JSON.parse(Buffer.from(exchange.dpop!.split(".")[0]!, "base64url").toString());
  expect(header).toMatchObject({ typ: "dpop+jwt", alg: "ES256", jwk: { kty: "EC" } });
  expect(header.jwk.d).toBeUndefined();
  const ciphertext = (await s.stored())!.ciphertext;
  expect(ciphertext).not.toContain("google-refresh");
  const credential = await s.db.run((q) => readAgentCredentialSteps(q, s.dir, s.id));
  const files = JSON.parse(credential!.blob!) as { path: string; data: string }[];
  const value = JSON.parse(Buffer.from(files[0]!.data, "base64").toString());
  expect(value).toMatchObject({
    methodID: "google-ai-plan",
    refresh: "google-refresh-1",
    metadata: { email: "plan@test.invalid", sub: "google-sub", dpopNonce: "nonce-1" },
  });
  const [delivered] = runnerSignIn(
    ownAgents(),
    "opencode",
    credential!.blob!,
    "google-ai-plan",
  ).files;
  expect(JSON.parse(Buffer.from(delivered!.data, "base64").toString())).toEqual({
    ...value,
    refresh: "",
  });
  expect(() => runnerSignIn(ownAgents(), "opencode", credential!.blob!, "device")).toThrow();
  expect(() => runnerSignIn(ownAgents(), "opencode", credential!.blob!, "unknown")).toThrow();
  const [account] = await s.db.run((q) => agentAccountOverviewSteps(q, "w", Date.now()));
  expect(account!.signIn).toEqual({ id: "google-ai-plan", label: "Google AI plan" });
  expect(await s.auth.refresh(s.id)).toBe(true);
  const refresh = s.fake.calls[1]!;
  expect(refresh.form).toMatchObject({
    grant_type: "refresh_token",
    refresh_token: "google-refresh-1",
  });
  const claims = JSON.parse(Buffer.from(refresh.dpop!.split(".")[1]!, "base64url").toString());
  expect(claims).toMatchObject({ htm: "POST", htu: s.fake.endpoints.token, nonce: "nonce-1" });
  s.fake.revokeRefresh();
  expect(await s.auth.refresh(s.id)).toBe(false);
  expect(await s.db.run((q) => agentAuthFailureSteps(q, s.id))).not.toBeNull();
  await s.auth.signOut("w", s.id);
  expect(s.fake.calls.at(-1)).toMatchObject({
    path: "/revoke",
    form: { token: "google-refresh-2" },
  });
  expect((await s.stored())!.ciphertext).toBe("");
});

test("removing a Google account forgets its login and revokes its refresh token", async () => {
  const s = await setup();
  await s.paste((await s.start()).searchParams.get("state")!);
  expect(await s.auth.signOut("w", s.id, true)).toBeNull();
  expect(await s.db.run((q) => agentAccountOverviewSteps(q, "w", Date.now()))).toEqual([]);
  expect((await s.stored())!.ciphertext).toBe("");
  expect(s.fake.calls.at(-1)).toMatchObject({
    path: "/revoke",
    form: { token: "google-refresh-1" },
  });
});

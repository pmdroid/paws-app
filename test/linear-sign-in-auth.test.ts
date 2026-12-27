import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { LINEAR_ACTOR, LINEAR_APP_SCOPES } from "../src/linear";
import { linearSignInAuth, readLinearSignIn, saveLinearSignIn, tempHome } from "./helpers";
import { tempStore } from "./pglite";

const closers: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

const HOUR = 60 * 60 * 1000;

async function setup(
  options: Parameters<typeof linearSignInAuth>[2] & { signedIn?: boolean; status?: number } = {},
) {
  const { signedIn = true, status = 200, ...rest } = options;
  const { db, close } = await tempStore();
  closers.push(close);
  const secretsDir = join(tempHome(), "secrets");
  let clock = 1_000_000;
  const save = (accessToken: string) =>
    saveLinearSignIn(db, secretsDir, {
      accessToken,
      refreshToken: "refresh-0",
      expiresAtMs: clock + HOUR,
      scope: LINEAR_APP_SCOPES,
      actor: LINEAR_ACTOR,
    });
  if (signedIn) await save("access-0");
  const refreshes: string[] = [];
  const fetch = async (_input: string | URL | Request, init?: RequestInit) => {
    refreshes.push(new URLSearchParams(String(init?.body)).get("refresh_token") ?? "");
    const issued = refreshes.length;
    return Response.json(
      {
        access_token: `access-${issued}`,
        refresh_token: `refresh-${issued}`,
        expires_in: 3600,
        scope: LINEAR_APP_SCOPES,
      },
      { status },
    );
  };
  const reader = () => linearSignInAuth(db, secretsDir, { fetch, now: () => clock, ...rest });
  return {
    refreshes,
    save,
    reader,
    auth: reader(),
    advance: (ms: number) => (clock += ms),
    saved: () => readLinearSignIn(db, secretsDir),
  };
}

test("the saved sign-in refreshes in the install, once for two readers", async () => {
  const env = await setup();
  expect(await env.auth.hasToken()).toBe(true);
  expect(await env.auth.ensureFresh()).toBe("access-0");

  env.advance(2 * HOUR);
  expect(await Promise.all([env.auth.ensureFresh(), env.reader().ensureFresh()])).toEqual([
    "access-1",
    "access-1",
  ]);
  expect(env.refreshes).toEqual(["refresh-0"]);
  expect(await env.saved()).toMatchObject({ accessToken: "access-1", refreshToken: "refresh-1" });
});

test("a Paws with no Linear sign-in has no token", async () => {
  const env = await setup({ signedIn: false });
  expect(await env.auth.hasToken()).toBe(false);
  await expect(env.auth.ensureFresh()).rejects.toThrow("Linear isn't connected.");
  await expect(env.auth.forceRefresh()).rejects.toThrow("Linear isn't connected.");
  await expect(env.auth.assertAuthorized!()).rejects.toThrow("Linear isn't connected.");
  expect(env.refreshes).toEqual([]);
});

test("a revoked Linear app stops every read and refresh", async () => {
  let allowed = true;
  const env = await setup({ isAuthorized: async () => allowed });
  expect(await env.auth.ensureFresh()).toBe("access-0");

  allowed = false;
  await expect(env.auth.assertAuthorized!()).rejects.toThrow("Linear app access was revoked");
  await expect(env.auth.ensureFresh()).rejects.toThrow("Linear app access was revoked");
  await expect(env.auth.forceRefresh()).rejects.toThrow("Linear app access was revoked");
  expect(env.refreshes).toEqual([]);
});

test("a refused refresh gives way to a token saved in the meantime", async () => {
  const saved = Promise.withResolvers<void>();
  const errors: Error[] = [];
  const env = await setup({
    fetch: async () => {
      await saved.promise;
      return new Response(null, { status: 400 });
    },
    onReconnect: (error) => errors.push(error),
  });
  env.advance(2 * HOUR);
  const refreshing = env.auth.ensureFresh();
  await env.save("access-new");
  saved.resolve();
  expect(await refreshing).toBe("access-new");
  expect(errors).toEqual([]);
});

test("a refresh that Linear refuses asks for a reconnect", async () => {
  const errors: Error[] = [];
  const env = await setup({ status: 400, onReconnect: (error) => errors.push(error) });
  env.advance(2 * HOUR);
  await expect(env.auth.ensureFresh()).rejects.toThrow("Linear refused the token refresh");
  expect(errors).toHaveLength(1);
});

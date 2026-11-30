import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import {
  LINEAR_ACTOR,
  LINEAR_APP_SCOPES,
  createLinearAuth,
  createLinearClient,
  exchangeLinearCode,
  importLinearTokenFile,
  LinearHttpError,
  linearAuthorizeUrl,
  linearNeedsReconnect,
  readStoredToken,
  writeStoredToken,
  type FetchLike,
} from "../src/linear";
import { isTransient } from "../src/core";
import type { Db } from "../src/db";
import { tempHome } from "./helpers";
import { tempStore } from "./pglite";
import { waitFor } from "./wait-for";

describe("linear oauth", () => {
  test("authorize url installs the app actor with agent scopes", () => {
    const url = new URL(
      linearAuthorizeUrl({
        clientId: "client-1",
        redirectUri: "http://127.0.0.1:8787/oauth/linear/callback",
        state: "state-1",
      }),
    );
    expect(url.origin + url.pathname).toBe("https://linear.app/oauth/authorize");
    expect(url.searchParams.get("actor")).toBe(LINEAR_ACTOR);
    expect(url.searchParams.get("scope")).toBe(LINEAR_APP_SCOPES);
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("state")).toBe("state-1");
  });

  test("refresh rotates the stored token and keeps it sealed in the database", async () => {
    const db = (await tempStore()).db;
    const secretsDir = join(tempHome(), "secrets");
    const calls: string[] = [];
    const fetchImpl: FetchLike = async (input, init) => {
      const url = String(input);
      calls.push(url);
      const body = init?.body instanceof URLSearchParams ? init.body : new URLSearchParams();
      expect(body.get("grant_type")).toBe("refresh_token");
      expect(body.get("refresh_token")).toBe("refresh-1");
      return Response.json({
        access_token: "access-2",
        refresh_token: "refresh-2",
        expires_in: 3600,
        scope: "read write",
      });
    };
    const auth = await createLinearAuth({
      db,
      secretsDir,
      clientId: "client-1",
      clientSecret: "secret-1",
      bootstrapAccessToken: "access-1",
      bootstrapRefreshToken: "refresh-1",
      fetch: fetchImpl,
      now: () => 1_000,
    });
    expect(await auth.hasToken()).toBe(true);
    const sealed = async () =>
      JSON.stringify(await db.run((q) => q.all(q.orm.select().from(q.t.secret))));
    for (const secret of ["access-1", "refresh-1"]) expect(await sealed()).not.toContain(secret);
    const access = await auth.ensureFresh();
    expect(access).toBe("access-2");
    expect(await readStoredToken(db, secretsDir)).toMatchObject({
      accessToken: "access-2",
      refreshToken: "refresh-2",
      actor: "app",
      expiresAtMs: 1_000 + 3_600_000,
    });
    for (const secret of ["access-2", "refresh-2"]) expect(await sealed()).not.toContain(secret);
    const again = await auth.ensureFresh();
    expect(again).toBe("access-2");
    expect(calls).toHaveLength(1);
  });

  test("an imported access-only token file keeps the bootstrap lifetime", async () => {
    const db = (await tempStore()).db;
    const secretsDir = join(tempHome(), "secrets");
    mkdirSync(secretsDir, { recursive: true });
    const path = join(secretsDir, "acme-linear.json");
    writeFileSync(path, JSON.stringify({ accessToken: "acme-access" }), { mode: 0o600 });
    expect(await importLinearTokenFile(db, secretsDir, path, 1_000)).toBe(true);
    expect(await readStoredToken(db, secretsDir)).toMatchObject({
      accessToken: "acme-access",
      refreshToken: null,
      expiresAtMs: 1_000 + 23 * 60 * 60 * 1000,
    });
    const auth = await createLinearAuth({
      db,
      secretsDir,
      clientId: "acme-client",
      clientSecret: "acme-secret",
      fetch: async () => {
        throw new Error("No refresh is needed.");
      },
      now: () => 2_000,
    });
    expect(await auth.ensureFresh()).toBe("acme-access");
  });

  test("a 401 refreshes once and retries the GraphQL call", async () => {
    const db = (await tempStore()).db;
    const secretsDir = join(tempHome(), "secrets");
    const graphql: string[] = [];
    const fetchImpl: FetchLike = async (input, init) => {
      const url = String(input);
      if (url.includes("/oauth/token")) {
        return Response.json({
          access_token: "access-2",
          refresh_token: "refresh-2",
          expires_in: 3600,
        });
      }
      const header = new Headers(init?.headers).get("authorization");
      graphql.push(header ?? "");
      if (header === "Bearer access-1") return new Response("no", { status: 401 });
      return Response.json({ data: { viewer: { id: "app-user" } } });
    };
    const auth = await createLinearAuth({
      db,
      secretsDir,
      clientId: "client-1",
      clientSecret: "secret-1",
      bootstrapAccessToken: "access-1",
      bootstrapRefreshToken: "refresh-1",
      fetch: fetchImpl,
      now: () => 5_000,
    });
    const stored = await readStoredToken(db, secretsDir);
    if (stored === null) throw new Error("missing token");
    await writeStoredToken(db, secretsDir, {
      ...stored,
      expiresAtMs: 5_000 + 60 * 60 * 1000,
    });
    const client = createLinearClient({ auth, fetch: fetchImpl });
    const data = (await client.query("query { viewer { id } }")) as { viewer: { id: string } };
    expect(data.viewer.id).toBe("app-user");
    expect(graphql).toEqual(["Bearer access-1", "Bearer access-2"]);
  });

  test("an authorization check that fails after the rotated token is saved leaves that token stored", async () => {
    const store = await tempStore();
    const secretsDir = join(tempHome(), "secrets");
    const seen: (string | null | undefined)[] = [];
    try {
      const auth = await createLinearAuth({
        db: store.db,
        secretsDir,
        clientId: "client-1",
        clientSecret: "secret-1",
        bootstrapAccessToken: "access-1",
        bootstrapRefreshToken: "refresh-1",
        isAuthorized: async () => {
          const stored = (await readStoredToken(store.db, secretsDir))?.refreshToken;
          seen.push(stored);
          return stored !== "refresh-2";
        },
        fetch: async () =>
          Response.json({ access_token: "access-2", refresh_token: "refresh-2", expires_in: 3600 }),
        now: () => 1_000,
      });
      await expect(auth.ensureFresh()).rejects.toThrow("Linear app access was revoked");
      expect(seen.at(-1)).toBe("refresh-2");
      expect(seen.slice(0, -1).every((token) => token === "refresh-1")).toBe(true);
      expect((await readStoredToken(store.db, secretsDir))?.refreshToken).toBe("refresh-2");
    } finally {
      await store.close();
    }
  });

  test("exchanges an authorization code without echoing the token on failure", async () => {
    const token = await exchangeLinearCode({
      clientId: "client-1",
      clientSecret: "secret-1",
      code: "code-1",
      redirectUri: "http://127.0.0.1:8787/callback",
      now: 10,
      fetch: async (_input, init) => {
        const body = init?.body instanceof URLSearchParams ? init.body : new URLSearchParams();
        expect(body.get("grant_type")).toBe("authorization_code");
        expect(body.get("code")).toBe("code-1");
        return Response.json({
          access_token: "access-1",
          refresh_token: "refresh-1",
          expires_in: 10,
        });
      },
    });
    expect(token.accessToken).toBe("access-1");
    expect(token.expiresAtMs).toBe(10_010);
    await expect(
      exchangeLinearCode({
        clientId: "client-1",
        clientSecret: "secret-1",
        code: "nope",
        redirectUri: "http://127.0.0.1/callback",
        fetch: async () => new Response("refresh-1 access-1", { status: 400 }),
      }),
    ).rejects.toThrow("HTTP 400");
  });
});

describe("linear token freshness", () => {
  test("calls holding a valid token proceed while a refresh takes 30 s", async () => {
    const db = (await tempStore()).db;
    const secretsDir = join(tempHome(), "secrets");
    const clock = 1_000_000;
    await writeStoredToken(db, secretsDir, {
      accessToken: "access-1",
      refreshToken: "refresh-1",
      expiresAtMs: clock + 600_000,
      scope: LINEAR_APP_SCOPES,
      actor: LINEAR_ACTOR,
    });
    let answer: (response: Response) => void = () => {};
    let refreshes = 0;
    const auth = await createLinearAuth({
      db,
      secretsDir,
      clientId: "client-1",
      clientSecret: "secret-1",
      fetch: () => {
        refreshes += 1;
        return new Promise<Response>((resolve) => (answer = resolve));
      },
      now: () => clock,
    });
    expect(await auth.ensureFresh()).toBe("access-1");
    const refreshing = auth.forceRefresh();
    const second = auth.forceRefresh();
    expect(await auth.ensureFresh()).toBe("access-1");
    expect(await auth.ensureFresh()).toBe("access-1");
    await waitFor(() => refreshes === 1);
    expect(await auth.ensureFresh()).toBe("access-1");
    answer(
      Response.json({ access_token: "access-2", refresh_token: "refresh-2", expires_in: 3600 }),
    );
    expect(await refreshing).toBe("access-2");
    expect(await second).toBe("access-2");
    expect(refreshes).toBe(1);
    expect(await auth.ensureFresh()).toBe("access-2");
  });
});

describe("linear token refresh failures", () => {
  async function refreshFailure(input: {
    fetch: FetchLike;
    db?: (db: Db) => Db;
    refreshToken?: string | null;
  }): Promise<unknown> {
    const store = await tempStore();
    const secretsDir = join(tempHome(), "secrets");
    try {
      await writeStoredToken(store.db, secretsDir, {
        accessToken: "access-1",
        refreshToken: input.refreshToken === undefined ? "refresh-1" : input.refreshToken,
        expiresAtMs: 0,
        scope: LINEAR_APP_SCOPES,
        actor: LINEAR_ACTOR,
      });
      const auth = await createLinearAuth({
        db: input.db?.(store.db) ?? store.db,
        secretsDir,
        clientId: "client-1",
        clientSecret: "secret-1",
        fetch: input.fetch,
      });
      const error = await auth.forceRefresh().then(
        () => new Error("The refresh succeeded."),
        (caught: unknown) => caught,
      );
      expect((await readStoredToken(store.db, secretsDir))?.refreshToken).toBe(
        input.refreshToken === undefined ? "refresh-1" : input.refreshToken,
      );
      return error;
    } finally {
      await store.close();
    }
  }

  function causes(error: unknown): unknown[] {
    const chain: unknown[] = [];
    for (let current = error; current instanceof Error; current = current.cause)
      chain.push(current);
    return chain;
  }

  test.each([500, 503, 429])(
    "a token endpoint HTTP %i stays retryable with its cause",
    async (status) => {
      const error = await refreshFailure({
        fetch: async () => new Response("unavailable", { status }),
      });
      expect(linearNeedsReconnect(error)).toBe(false);
      expect(isTransient(error)).toBe(true);
      expect(
        causes(error).some((cause) => cause instanceof LinearHttpError && cause.status === status),
      ).toBe(true);
    },
  );

  test("a network failure at the token endpoint stays retryable with its cause", async () => {
    const network = new TypeError("fetch failed");
    const error = await refreshFailure({
      fetch: async () => {
        throw network;
      },
    });
    expect(linearNeedsReconnect(error)).toBe(false);
    expect(isTransient(error)).toBe(true);
    expect(causes(error)).toContain(network);
  });

  test("a database error while publishing the rotated token stays retryable with its cause", async () => {
    const lost = Object.assign(new Error("Connection terminated unexpectedly"), {
      code: "ECONNRESET",
    });
    let rotated = false;
    const error = await refreshFailure({
      fetch: async () => {
        rotated = true;
        return Response.json({
          access_token: "access-2",
          refresh_token: "refresh-2",
          expires_in: 3600,
        });
      },
      db: (db) =>
        new Proxy(db, {
          get(target, key, receiver) {
            const value: unknown = Reflect.get(target, key, receiver);
            if (key !== "transaction" || typeof value !== "function") return value;
            return (...args: unknown[]) => {
              if (rotated) return Promise.reject(lost);
              return Reflect.apply(value, target, args);
            };
          },
        }),
    });
    expect(linearNeedsReconnect(error)).toBe(false);
    expect(isTransient(error)).toBe(true);
    expect(causes(error)).toContain(lost);
  });

  test.each([400, 401])(
    "Linear refusing the grant with HTTP %i asks for a reconnect",
    async (status) => {
      const error = await refreshFailure({
        fetch: async () => Response.json({ error: "invalid_grant" }, { status }),
      });
      expect(linearNeedsReconnect(error)).toBe(true);
    },
  );

  test("a stored token without a refresh token asks for a reconnect without a request", async () => {
    let requests = 0;
    const error = await refreshFailure({
      refreshToken: null,
      fetch: async () => {
        requests += 1;
        throw new Error("No refresh request should run.");
      },
    });
    expect(linearNeedsReconnect(error)).toBe(true);
    expect(requests).toBe(0);
  });

  test("an authorization check that fails once Linear has rotated the token keeps the new refresh token stored and unused", async () => {
    const store = await tempStore();
    const secretsDir = join(tempHome(), "secrets");
    let rotated = false;
    let authorized = true;
    const graphql: string[] = [];
    const fetchImpl: FetchLike = async (input, init) => {
      if (String(input).includes("/oauth/token")) {
        rotated = true;
        return Response.json({
          access_token: "access-2",
          refresh_token: "refresh-2",
          expires_in: 3600,
        });
      }
      graphql.push(new Headers(init?.headers).get("authorization") ?? "");
      return Response.json({ data: { viewer: { id: "app-user" } } });
    };
    try {
      const auth = await createLinearAuth({
        db: store.db,
        secretsDir,
        clientId: "client-1",
        clientSecret: "secret-1",
        bootstrapAccessToken: "access-1",
        bootstrapRefreshToken: "refresh-1",
        isAuthorized: async () => authorized && !rotated,
        fetch: fetchImpl,
        now: () => 1_000,
      });
      await expect(auth.ensureFresh()).rejects.toThrow("Linear app access was revoked");
      expect(await readStoredToken(store.db, secretsDir)).toMatchObject({
        accessToken: "access-2",
        refreshToken: "refresh-2",
      });
      const client = createLinearClient({ auth, fetch: fetchImpl });
      await expect(client.query("query { viewer { id } }")).rejects.toThrow("revoked");
      expect(graphql).toEqual([]);
      authorized = false;
      rotated = false;
      await expect(auth.ensureFresh()).rejects.toThrow("revoked");
    } finally {
      await store.close();
    }
  });
});

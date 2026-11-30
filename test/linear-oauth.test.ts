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
  linearAuthorizeUrl,
  linearNeedsReconnect,
  readStoredToken,
  writeStoredToken,
  type FetchLike,
} from "../src/linear";
import { isTransient } from "../src/core";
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

  test("a token endpoint outage or network failure stays retryable while a refused grant needs reconnecting", async () => {
    const store = await tempStore();
    const secretsDir = join(tempHome(), "secrets");
    const answers: (() => Response)[] = [
      () => new Response("unavailable", { status: 503 }),
      () => {
        throw Object.assign(new TypeError("Unable to connect"), { code: "ECONNREFUSED" });
      },
      () => Response.json({ error: "invalid_grant" }, { status: 400 }),
    ];
    try {
      const auth = await createLinearAuth({
        db: store.db,
        secretsDir,
        clientId: "client-1",
        clientSecret: "secret-1",
        bootstrapAccessToken: "access-1",
        bootstrapRefreshToken: "refresh-1",
        fetch: async () => answers.shift()!(),
        now: () => 1_000,
      });
      const failures: unknown[] = [];
      for (let attempt = 0; attempt < 3; attempt++)
        failures.push(await auth.ensureFresh().catch((error: unknown) => error));
      expect(failures.map((error) => [linearNeedsReconnect(error), isTransient(error)])).toEqual([
        [false, true],
        [false, true],
        [true, false],
      ]);
      expect((await readStoredToken(store.db, secretsDir))?.refreshToken).toBe("refresh-1");
    } finally {
      await store.close();
    }
  });

  test("a transient database failure during a refresh stays retryable", async () => {
    const store = await tempStore();
    let down = false;
    const db = new Proxy(store.db, {
      get(target, key) {
        if (down && key === "transaction")
          return async () => {
            throw Object.assign(new Error("connection reset"), { code: "ECONNRESET" });
          };
        const value: unknown = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    try {
      const auth = await createLinearAuth({
        db,
        secretsDir: join(tempHome(), "secrets"),
        clientId: "client-1",
        clientSecret: "secret-1",
        bootstrapAccessToken: "access-1",
        bootstrapRefreshToken: "refresh-1",
        fetch: async () =>
          Response.json({ access_token: "access-2", refresh_token: "refresh-2", expires_in: 3600 }),
        now: () => 1_000,
      });
      down = true;
      const failure = await auth.ensureFresh().catch((error: unknown) => error);
      expect([linearNeedsReconnect(failure), isTransient(failure)]).toEqual([false, true]);
      down = false;
      expect(await auth.ensureFresh()).toBe("access-2");
    } finally {
      await store.close();
    }
  });

  test("a transient database failure while saving a rotated token stays retryable and saves that rotation next", async () => {
    const store = await tempStore();
    const secretsDir = join(tempHome(), "secrets");
    let rotatedTokens = 0;
    let failNextTransaction = false;
    const db = new Proxy(store.db, {
      get(target, key) {
        if (key === "transaction" && failNextTransaction)
          return async () => {
            failNextTransaction = false;
            throw Object.assign(new Error("connection reset"), { code: "ECONNRESET" });
          };
        const value: unknown = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    try {
      const auth = await createLinearAuth({
        db,
        secretsDir,
        clientId: "client-1",
        clientSecret: "secret-1",
        bootstrapAccessToken: "access-1",
        bootstrapRefreshToken: "refresh-1",
        fetch: async () => {
          rotatedTokens += 1;
          failNextTransaction = rotatedTokens === 1;
          return Response.json({
            access_token: `access-${rotatedTokens + 1}`,
            refresh_token: `refresh-${rotatedTokens + 1}`,
            expires_in: 3600,
          });
        },
        now: () => 1_000,
      });
      const failure = await auth.ensureFresh().catch((error: unknown) => error);
      expect([linearNeedsReconnect(failure), isTransient(failure)]).toEqual([false, true]);
      expect(await auth.ensureFresh()).toBe("access-2");
      expect(rotatedTokens).toBe(1);
      expect(await readStoredToken(store.db, secretsDir)).toMatchObject({
        accessToken: "access-2",
        refreshToken: "refresh-2",
      });
    } finally {
      await store.close();
    }
  });

  test("a refresh job exhausted by an outage retries once Linear answers again", async () => {
    const store = await tempStore();
    const answers: (() => Response)[] = [
      () => new Response("unavailable", { status: 503 }),
      () =>
        Response.json({ access_token: "access-2", refresh_token: "refresh-2", expires_in: 3600 }),
    ];
    try {
      const auth = await createLinearAuth({
        db: store.db,
        secretsDir: join(tempHome(), "secrets"),
        clientId: "client-1",
        clientSecret: "secret-1",
        bootstrapAccessToken: "access-1",
        bootstrapRefreshToken: "refresh-1",
        fetch: async () => answers.shift()!(),
        now: () => 1_000,
      });
      const jobs = () =>
        store.db.run((q) =>
          q.all(q.orm.select({ id: q.t.job.id, status: q.t.job.status }).from(q.t.job)),
        );
      const outage = await auth.ensureFresh().catch((error: unknown) => error);
      expect(linearNeedsReconnect(outage)).toBe(false);
      await store.db.run((q) => q.exec(q.orm.update(q.t.job).set({ status: "dead" })));
      const [exhausted] = await jobs();
      expect(await auth.ensureFresh()).toBe("access-2");
      expect(answers).toHaveLength(0);
      expect(await jobs()).toEqual([{ id: exhausted!.id, status: "done" }]);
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

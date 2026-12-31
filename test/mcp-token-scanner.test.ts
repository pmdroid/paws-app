import { afterEach, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import {
  createMcpGrantSteps,
  insertMcpTokenSteps,
  mcpGrantSteps,
  mcpTokenSteps,
  revokeMcpGrantSteps,
  upsertMcpClientSteps,
  type Db,
  type Q,
  type Steps,
} from "../src/db";
import { setJournalSink } from "../src/journal";
import {
  FakeMcpTokenScanner,
  isPawsToken,
  pawsTokensIn,
  revokeTokensInText,
} from "../src/mcp-oauth";
import { describePglite, type PgliteTestDb } from "./pglite-fixtures";
import { MCP_ADDRESS } from "./signed-in-plugins";

const opened: PgliteTestDb[] = [];
const restores: (() => void)[] = [];
afterEach(async () => {
  for (const restore of restores.splice(0)) restore();
  for (const handle of opened.splice(0)) await handle.close();
});

const W = "W1";
const CLIENT = "https://client.example/metadata.json";
const DAY = 24 * 60 * 60 * 1000;
const NOW = 1_000_000_000_000;
const SCAN = NOW + 1000;

function pawsToken(prefix: "pawsat_" | "pawsrt_"): string {
  const head = `${prefix}${randomBytes(32).toString("base64url")}`;
  return `${head}${createHash("sha256").update(head).digest().subarray(0, 4).toString("base64url")}`;
}

const stored = (token: string) => createHash("sha256").update(token).digest("hex");

function changedAt(token: string, index: number): string {
  const replacement = token[index] === "A" ? "B" : "A";
  return `${token.slice(0, index)}${replacement}${token.slice(index + 1)}`;
}

type Counted = { db: Db; runs: number; transactions: number; queries: number; lookups: string[][] };

function counting(db: Db): Counted {
  const counted: Counted = { db, runs: 0, transactions: 0, queries: 0, lookups: [] };
  function watch<T>(body: (q: Q) => Steps<T>, lookup: boolean) {
    return function* (q: Q): Steps<T> {
      const steps = body(q);
      let next = steps.next();
      while (next.done !== true) {
        const step = next.value as {
          kind: string;
          query?: { toSQL?: () => { params: unknown[] } };
        };
        if (step.kind !== "transaction") counted.queries += 1;
        if (lookup && step.kind === "all" && step.query?.toSQL !== undefined)
          counted.lookups.push(
            step.query
              .toSQL()
              .params.filter(
                (param): param is string =>
                  typeof param === "string" && /^[0-9a-f]{64}$/.test(param),
              ),
          );
        next = steps.next(yield next.value);
      }
      return next.value;
    };
  }
  counted.db = {
    orm: db.orm,
    run(body) {
      counted.runs += 1;
      return db.run(watch(body, true));
    },
    transaction(body) {
      counted.transactions += 1;
      return db.transaction(watch(body, false));
    },
  };
  return counted;
}

async function connect(open: () => Promise<PgliteTestDb>): Promise<Db> {
  const handle = await open();
  opened.push(handle);
  const db = handle.db;
  await db.run(function* (q) {
    yield* q.exec(
      q.orm
        .insert(q.t.workspace)
        .values({ id: W, linearOrganizationId: "org-W1", name: "W1", createdAt: 0 }),
    );
    yield* q.exec(
      q.orm
        .insert(q.t.workspaceUser)
        .values([{ id: "U1", linearUserId: "linear-U1", name: "One", email: "one@example.test" }]),
    );
    yield* upsertMcpClientSteps(q, {
      workspaceId: W,
      clientId: CLIENT,
      kind: "cimd",
      name: "Example client",
      redirectUris: ["https://client.example/callback"],
      createdAt: 0,
      metadataFetchedAt: 0,
    });
  });
  return db;
}

async function connection(db: Db, id: string, expiresAt = NOW + 90 * DAY) {
  const access = pawsToken("pawsat_");
  const refresh = pawsToken("pawsrt_");
  await db.run(function* (q) {
    yield* createMcpGrantSteps(q, {
      address: MCP_ADDRESS,
      id,
      workspaceId: W,
      userId: "U1",
      clientId: CLIENT,
      label: `Connection ${id}`,
      scopes: ["paws:runtime:read"],
      repositories: null,
      expiresAt,
      now: NOW,
    });
    for (const [token, kind] of [
      [access, "access"],
      [refresh, "refresh"],
    ] as const)
      yield* insertMcpTokenSteps(q, {
        tokenHash: stored(token),
        grantId: id,
        kind,
        expiresAt: Math.min(expiresAt, NOW + (kind === "access" ? 3_600_000 : 30 * DAY)),
        now: NOW,
      });
  });
  return { access, refresh };
}

function audits(db: Db) {
  return db.run((q) =>
    q.all(
      q.orm
        .select({
          workspaceId: q.t.workspaceAccessAudit.workspaceId,
          userId: q.t.workspaceAccessAudit.userId,
          action: q.t.workspaceAccessAudit.action,
          subject: q.t.workspaceAccessAudit.subject,
        })
        .from(q.t.workspaceAccessAudit),
    ),
  );
}

async function expectEnded(db: Db, id: string, tokens: readonly string[]) {
  const grant = await db.run((q) => mcpGrantSteps(q, id));
  expect(grant?.revokedAt).toBe(SCAN);
  expect(grant?.revokedReason).toBe("token_exposed");
  for (const token of tokens) {
    const row = await db.run((q) => mcpTokenSteps(q, stored(token)));
    expect(row?.revokedAt).not.toBeNull();
  }
}

async function expectLive(db: Db, id: string) {
  expect((await db.run((q) => mcpGrantSteps(q, id)))?.revokedAt).toBeNull();
}

test("the token shape passes a checksum check and ignores Paws identifiers", () => {
  const access = pawsToken("pawsat_");
  const refresh = pawsToken("pawsrt_");
  expect(isPawsToken(access)).toBe(true);
  expect(isPawsToken(refresh)).toBe(true);
  expect(isPawsToken(changedAt(access, 20))).toBe(false);
  expect(isPawsToken(changedAt(access, access.length - 1))).toBe(false);
  expect(isPawsToken(`pawsrt_${access.slice(7)}`)).toBe(false);
  expect(isPawsToken(access.slice(0, -1))).toBe(false);
  expect(
    pawsTokensIn("paws_alive paws_runner_host paws_runner_port paws_evidence_dir PAWS_HOME"),
  ).toEqual([]);
  expect(pawsTokensIn(`pawsat_${access}`)).toEqual([access]);
  expect(pawsTokensIn(`x${refresh}y ${access} ${refresh}`)).toEqual([refresh, access]);
});

describePglite((open) => {
  test("an exposed access token ends its connection", async () => {
    const db = await connect(open);
    const { access, refresh } = await connection(db, "G1");
    const store = counting(db);
    expect(await revokeTokensInText(store.db, `here is ${access} by mistake`, SCAN)).toBe(true);
    expect(store.lookups).toEqual([[stored(access)]]);
    expect(store.transactions).toBe(1);
    await expectEnded(db, "G1", [access, refresh]);
    expect(await audits(db)).toEqual([
      { workspaceId: W, userId: null, action: "mcp.connection.token_exposed", subject: "G1" },
    ]);
  });

  test("an exposed refresh token ends its connection", async () => {
    const db = await connect(open);
    const { access, refresh } = await connection(db, "G1");
    expect(await revokeTokensInText(db, refresh, SCAN)).toBe(true);
    await expectEnded(db, "G1", [access, refresh]);
    expect((await audits(db)).map((row) => [row.userId, row.subject])).toEqual([[null, "G1"]]);
  });

  test("both tokens of one connection write one audit row", async () => {
    const db = await connect(open);
    const { access, refresh } = await connection(db, "G1");
    expect(await revokeTokensInText(db, `${access}\n${refresh}`, SCAN)).toBe(true);
    await expectEnded(db, "G1", [access, refresh]);
    expect((await audits(db)).length).toBe(1);
  });

  test("tokens of two connections end both in one transaction", async () => {
    const db = await connect(open);
    const one = await connection(db, "G1");
    const two = await connection(db, "G2");
    const store = counting(db);
    expect(await revokeTokensInText(store.db, `${one.access} ${two.refresh}`, SCAN)).toBe(true);
    expect(store.runs).toBe(1);
    expect(store.transactions).toBe(1);
    await expectEnded(db, "G1", [one.access, one.refresh]);
    await expectEnded(db, "G2", [two.access, two.refresh]);
    expect((await audits(db)).map((row) => row.subject).toSorted()).toEqual(["G1", "G2"]);
  });

  test("a well-formed token that was never issued is looked up once and opens no transaction", async () => {
    const db = await connect(open);
    await connection(db, "G1");
    const store = counting(db);
    const unknown = pawsToken("pawsat_");
    expect(await revokeTokensInText(store.db, unknown, SCAN)).toBe(true);
    expect(store.runs).toBe(1);
    expect(store.queries).toBe(1);
    expect(store.lookups).toEqual([[stored(unknown)]]);
    expect(store.transactions).toBe(0);
    await expectLive(db, "G1");
  });

  test("text without a well-formed token touches no database", async () => {
    const db = await connect(open);
    const { access } = await connection(db, "G1");
    const store = counting(db);
    for (const text of [
      changedAt(access, 30),
      "paws_evidence_dir=/tmp/proof",
      "paws_alive",
      "PAWS_RUNNER_HOST paws_runner_host paws_runner_port",
      access.slice(0, -1),
      "",
    ])
      expect(await revokeTokensInText(store.db, text, SCAN)).toBe(false);
    expect(store.runs).toBe(0);
    expect(store.transactions).toBe(0);
    await expectLive(db, "G1");
  });

  test("a token repeated 100 times is looked up once", async () => {
    const db = await connect(open);
    const { access } = await connection(db, "G1");
    const store = counting(db);
    expect(await revokeTokensInText(store.db, access.repeat(100), SCAN)).toBe(true);
    expect(store.lookups).toEqual([[stored(access)]]);
    await expectEnded(db, "G1", [access]);
  });

  test("only the first 20 distinct tokens are looked up", async () => {
    const db = await connect(open);
    const late = await connection(db, "G1");
    const early = await connection(db, "G2");
    const unknown = Array.from({ length: 20 }, () => pawsToken("pawsat_"));
    const store = counting(db);
    expect(await revokeTokensInText(store.db, [...unknown, late.access].join(" "), SCAN)).toBe(
      true,
    );
    expect(store.lookups).toEqual([unknown.map(stored)]);
    expect(store.transactions).toBe(0);
    await expectLive(db, "G1");

    const first = counting(db);
    expect(await revokeTokensInText(first.db, [early.access, ...unknown].join(" "), SCAN)).toBe(
      true,
    );
    expect(first.lookups[0]?.length).toBe(20);
    await expectEnded(db, "G2", [early.access]);
    await expectLive(db, "G1");
  });

  test("a token glued to other text is still found", async () => {
    const db = await connect(open);
    const one = await connection(db, "G1");
    const two = await connection(db, "G2");
    expect(await revokeTokensInText(db, `${one.access}x`, SCAN)).toBe(true);
    expect(await revokeTokensInText(db, `Authorization: Bearer ${two.access}`, SCAN)).toBe(true);
    await expectEnded(db, "G1", [one.access]);
    await expectEnded(db, "G2", [two.access]);
  });

  test("a revoked or expired connection is left alone", async () => {
    const db = await connect(open);
    const revoked = await connection(db, "G1");
    const expired = await connection(db, "G2", NOW + 500);
    await db.run((q) =>
      revokeMcpGrantSteps(q, {
        workspaceId: W,
        userId: "U1",
        grantId: "G1",
        now: NOW,
        reason: "member",
      }),
    );
    const store = counting(db);
    expect(await revokeTokensInText(store.db, `${revoked.access} ${expired.refresh}`, SCAN)).toBe(
      true,
    );
    expect(store.transactions).toBe(0);
    expect((await db.run((q) => mcpGrantSteps(q, "G1")))?.revokedReason).toBe("member");
    expect((await db.run((q) => mcpGrantSteps(q, "G2")))?.revokedAt).toBeNull();
    expect(await audits(db)).toEqual([]);
  });

  test("no journal line or audit subject holds a token or its stored form", async () => {
    const db = await connect(open);
    const { access, refresh } = await connection(db, "G1");
    const lines: string[] = [];
    restores.push(setJournalSink((line) => lines.push(line)));
    expect(await revokeTokensInText(db, `${access} ${pawsToken("pawsrt_")}`, SCAN)).toBe(true);
    expect(lines).toEqual([]);
    const secrets = [access, refresh, stored(access), stored(refresh)];
    for (const row of await audits(db))
      for (const secret of secrets) expect(JSON.stringify(row)).not.toContain(secret);
  });
});

test("the fake ends a seeded connection and records no text", async () => {
  const fake = new FakeMcpTokenScanner();
  const access = pawsToken("pawsat_");
  const refresh = pawsToken("pawsrt_");
  fake.seed({ id: "G1", tokens: [access, refresh], expiresAt: NOW + DAY });
  expect(fake.tokenWorks(access, SCAN)).toBe(true);
  expect(await fake.revokeTokensInText(`token ${access}`, SCAN)).toBe(true);
  expect(fake.tokenWorks(access, SCAN)).toBe(false);
  expect(fake.tokenWorks(refresh, SCAN)).toBe(false);
  expect(fake.revokedReason("G1")).toBe("token_exposed");
  expect(await fake.revokeTokensInText("paws_alive", SCAN)).toBe(false);
  expect(fake.calls).toEqual([
    { now: SCAN, lookedUp: 1, revoked: ["G1"] },
    { now: SCAN, lookedUp: 0, revoked: [] },
  ]);
  expect(JSON.stringify(fake.calls)).not.toContain(access);
});

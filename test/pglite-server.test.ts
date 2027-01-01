import { expect, test } from "bun:test";
import { SQL } from "bun";
import { sql } from "drizzle-orm";
import type { Db } from "../src/db";
import { pgliteServer, rows, tempStore } from "./pglite";

const SERVER = process.env.PAWS_TEST_DATABASE_URL;

async function version(url: string): Promise<string> {
  const client = new SQL({ url, max: 1 });
  try {
    const [row] = await client`SELECT version() AS version`;
    return (row as { version: string }).version;
  } finally {
    await client.close();
  }
}

async function storeDatabase(db: Db): Promise<{ name: string; version: string }> {
  const [row] = await rows<{ name: string; version: string }>(
    db,
    sql`SELECT current_database() AS name, version() AS version`,
  );
  return row!;
}

async function seedItem(db: Db): Promise<void> {
  await db.run((q) =>
    q.exec(
      q.orm.insert(q.t.workItem).values({
        id: "pool-marker",
        delegationId: "delegation-pool",
        linearIssueId: "issue-pool",
        linearIdentifier: "pool",
        title: "pool",
        state: "queued",
        branchName: "paws/pool",
        position: 0,
        createdAt: 0,
      }),
    ),
  );
}

const items = (db: Db) => db.run((q) => q.all(q.orm.select().from(q.t.workItem)));

test("without PAWS_TEST_DATABASE_URL tempStore is in-memory PGlite, emptied on reuse", async () => {
  const first = await tempStore({});
  try {
    expect((await storeDatabase(first.db)).version).toContain("emscripten");
    await seedItem(first.db);
  } finally {
    await first.close();
  }
  const second = await tempStore({});
  try {
    expect(await items(second.db)).toEqual([]);
  } finally {
    await second.close();
  }
});

test("a store that lost a CHECK in a test is never given to the next one", async () => {
  const checks = async (db: Db) => {
    const [row] = await rows<{ count: string }>(
      db,
      sql`SELECT count(*) AS count FROM pg_constraint
          WHERE contype = 'c' AND conrelid = 'work_item'::regclass`,
    );
    return Number(row!.count);
  };
  const first = await tempStore();
  const whole = await checks(first.db);
  try {
    const [found] = await rows<{ name: string }>(
      first.db,
      sql`SELECT conname AS name FROM pg_constraint
          WHERE contype = 'c' AND conrelid = 'work_item'::regclass LIMIT 1`,
    );
    await rows(first.db, sql`ALTER TABLE work_item DROP CONSTRAINT ${sql.identifier(found!.name)}`);
    expect(await checks(first.db)).toBe(whole - 1);
  } finally {
    await first.close();
  }
  const second = await tempStore();
  try {
    expect(await checks(second.db)).toBe(whole);
  } finally {
    await second.close();
  }
});

test.skipIf(!SERVER)(
  "with PAWS_TEST_DATABASE_URL tempStore is a migrated database, emptied on reuse",
  async () => {
    const first = await tempStore({ PAWS_TEST_DATABASE_URL: SERVER });
    const second = await tempStore({ PAWS_TEST_DATABASE_URL: SERVER });
    const { name, version: serverVersion } = await storeDatabase(first.db);
    const firstName = name;
    try {
      expect(serverVersion).not.toContain("emscripten");
      expect(name).toStartWith("paws_test_");
      expect((await storeDatabase(second.db)).name).not.toBe(name);
      expect(await items(first.db)).toEqual([]);
      await seedItem(first.db);
    } finally {
      await first.close();
      await second.close();
    }
    const later = await tempStore({ PAWS_TEST_DATABASE_URL: SERVER });
    try {
      expect(await items(later.db)).toEqual([]);
    } finally {
      await later.close();
    }
    const admin = new SQL({ url: SERVER!, max: 1 });
    try {
      expect(await admin`SELECT 1 FROM pg_database WHERE datname = ${firstName}`).toHaveLength(1);
    } finally {
      await admin.close();
    }
  },
);

test("without PAWS_TEST_DATABASE_URL the test server is PGlite", async () => {
  const server = await pgliteServer({});
  try {
    expect(await version(server.url)).toContain("emscripten");
  } finally {
    await server.close();
  }
});

test.skipIf(!SERVER)(
  "with PAWS_TEST_DATABASE_URL each open test server is a separate, emptied database",
  async () => {
    const base = new URL(SERVER!);
    const first = await pgliteServer();
    const second = await pgliteServer();
    const name = new URL(first.url).pathname.slice(1);
    try {
      expect(new URL(first.url).host).toBe(base.host);
      expect(name).not.toBe(new URL(second.url).pathname.slice(1));
      expect(await version(first.url)).not.toContain("emscripten");
      expect(await items(first.store)).toEqual([]);
      await seedItem(first.store);
    } finally {
      await first.close();
      await second.close();
    }
    const later = await pgliteServer();
    try {
      expect(await items(later.store)).toEqual([]);
    } finally {
      await later.close();
    }
    const admin = new SQL({ url: SERVER!, max: 1 });
    try {
      expect(await admin`SELECT 1 FROM pg_database WHERE datname = ${name}`).toHaveLength(1);
    } finally {
      await admin.close();
    }
  },
);

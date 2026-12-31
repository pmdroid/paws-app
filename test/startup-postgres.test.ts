import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { getWorkItem, insertQueuedItem, openPawsStore, openPostgres } from "../src/db";
import { saveSecret, useDatabaseSecrets } from "../src/credentials";
import { startPaws } from "../src/index";
import { tempHome } from "./helpers";
import { pgliteServer } from "./pglite";

const start = (home: string, extra: Record<string, string> = {}) =>
  startPaws({
    PAWS_HOME: home,
    PAWS_PORT: "0",
    PAWS_HOST: "127.0.0.1",
    ...extra,
  });

test("without [database] url Paws starts on PGlite in pglite/ and keeps its rows across restarts", async () => {
  const home = tempHome();
  const first = await start(home);
  try {
    await insertQueuedItem(first.store, { id: "kept", now: 1 });
  } finally {
    await first.stop();
  }
  expect(existsSync(join(home, "pglite", "PG_VERSION"))).toBe(true);
  expect(existsSync(join(home, "paws.db"))).toBe(false);
  const second = await start(home);
  try {
    expect((await getWorkItem(second.store, "kept"))?.state).toBe("queued");
  } finally {
    await second.stop();
  }
});

test("with [database] url Paws migrates that Postgres and runs on it", async () => {
  const server = await pgliteServer();
  const home = tempHome();
  try {
    const paws = await start(home, { PAWS_DATABASE_URL: server.url });
    try {
      await insertQueuedItem(paws.store, { id: "remote", now: 1 });
      const health = await (await fetch(new URL("/health", paws.server.url))).json();
      expect(health).toMatchObject({ checks: { database: { status: "ok" } } });
    } finally {
      await paws.stop();
    }
    expect((await getWorkItem(server.store, "remote"))?.state).toBe("queued");
    expect(existsSync(join(home, "pglite"))).toBe(false);
  } finally {
    await server.close();
  }
});

test("with [database] url the runtime reads secrets kept only in the database", async () => {
  const server = await pgliteServer();
  const home = tempHome();
  const previous = process.env.PAWS_SECRET_KEY;
  process.env.PAWS_SECRET_KEY = randomBytes(32).toString("base64");
  try {
    const secrets = await useDatabaseSecrets(server.store, join(home, "secrets"));
    await saveSecret(
      join(home, "secrets", "github-browser-app.json"),
      JSON.stringify({ webhookSecret: "whsec-from-database" }),
    );
    await secrets.close();
    const paws = await start(home, { PAWS_DATABASE_URL: server.url });
    try {
      expect(paws.env.githubWebhookSecret).toBe("whsec-from-database");
    } finally {
      await paws.stop();
    }
    expect(existsSync(join(home, "secrets", "github-browser-app.json"))).toBe(false);
  } finally {
    if (previous === undefined) delete process.env.PAWS_SECRET_KEY;
    else process.env.PAWS_SECRET_KEY = previous;
    await server.close();
  }
});

const base = process.env.PAWS_TEST_DATABASE_URL;

test.skipIf(!base)(
  "control planes that start at once on an empty database all come up",
  async () => {
    const admin = openPostgres(base!);
    const name = `paws_test_together_${process.pid}`;
    await admin.$client.unsafe(`CREATE DATABASE "${name}"`);
    const url = new URL(base!);
    url.pathname = `/${name}`;
    try {
      const opened = await Promise.allSettled(
        Array.from({ length: 4 }, () => openPawsStore({ url: `${url}?max=1`, pgliteDir: "" })),
      );
      for (const one of opened) if (one.status === "fulfilled") await one.value.close();
      expect(opened.map(({ status }) => status)).toEqual(Array(4).fill("fulfilled"));
    } finally {
      await admin.$client.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      await admin.$client.close();
    }
  },
);

import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  claimSettingSteps,
  consumeBrowserInstallationSteps,
  readSettingSteps,
  resolveDashboardAliasSteps,
  saveBrowserInstallationSteps,
  updateSettingSteps,
  replaceSecretSteps,
  type Db,
} from "../src/db";
import { describePglite, insertWorkItemSteps, type PgliteTestDb } from "./pglite-fixtures";

const opened: PgliteTestDb[] = [];
afterEach(async () => {
  for (const handle of opened.splice(0)) await handle.close();
});

async function connect(open: () => Promise<PgliteTestDb>): Promise<Db> {
  const handle = await open();
  opened.push(handle);
  return handle.db;
}

describePglite((open) => {
  test("versioned secrets are inserted, replaced, removed and inserted again", async () => {
    const db = await connect(open);
    const put = (value: string | null, expected: number) =>
      db.run((q) => replaceSecretSteps(q, "oauth-linear-installation", value, expected, 5));
    expect(await put(null, 0)).toBeNull();
    expect(await put("one", 0)).toBe(1);
    expect(await put("two", 0)).toBeNull();
    expect(await put("two", 2)).toBeNull();
    expect(await put("two", 1)).toBe(2);
    expect(await put(null, 2)).toBe(3);
    expect(await put(null, 3)).toBeNull();
    expect(await put("four", 0)).toBe(4);
  });

  test("settings change from their stored value", async () => {
    const db = await connect(open);
    expect(await db.run((q) => readSettingSteps(q, "k"))).toBeNull();
    const seen: (string | null)[] = [];
    const append = (stored: string | null) => {
      seen.push(stored);
      return `${stored ?? ""}x`;
    };
    await db.transaction((q) => updateSettingSteps(q, "k", append, 1));
    await db.transaction((q) => updateSettingSteps(q, "k", append, 2));
    expect(seen).toEqual([null, "x"]);
    expect(await db.run((q) => readSettingSteps(q, "k"))).toBe("xx");
  });

  test("a durable setting claim can be won only once even with competing workers", async () => {
    const db = await connect(open);
    const key = "hetzner.firewall.claim.fixture";
    const claims = ["worker-a", "worker-b"];
    const wins = await Promise.all(
      claims.map((value) => db.transaction((q) => claimSettingSteps(q, key, value, 1))),
    );
    expect(wins.filter(Boolean)).toHaveLength(1);
    expect(await db.run((q) => readSettingSteps(q, key))).toBe(claims[wins.indexOf(true)]!);
    expect(await db.transaction((q) => claimSettingSteps(q, key, "worker-later", 9_000_000))).toBe(
      false,
    );
  });

  test("browser installations are consumed once and expire", async () => {
    const db = await connect(open);
    const request = { stateHash: "s", browserHash: "b", identity: "id", expiresAt: 100 };
    await db.run((q) => saveBrowserInstallationSteps(q, request));
    await db.run((q) =>
      saveBrowserInstallationSteps(q, { ...request, stateHash: "late", expiresAt: 700_100 }),
    );
    expect(await db.run((q) => consumeBrowserInstallationSteps(q, "s", "b", 0))).toBeNull();
    await db.run((q) =>
      saveBrowserInstallationSteps(q, { ...request, stateHash: "s2", expiresAt: 700_200 }),
    );
    expect(await db.run((q) => consumeBrowserInstallationSteps(q, "s2", "other", 0))).toBeNull();
    expect(await db.run((q) => consumeBrowserInstallationSteps(q, "s2", "b", 700_300))).toBeNull();
    expect(await db.run((q) => consumeBrowserInstallationSteps(q, "late", "b", 0))).toBe("id");
    expect(await db.run((q) => consumeBrowserInstallationSteps(q, "late", "b", 0))).toBeNull();
  });

  test("dashboard aliases resolve to visible items' public ids", async () => {
    const db = await connect(open);
    await db.run(function* (q) {
      const { run, workItem } = q.t;
      for (const [id, identifier, session, at] of [
        ["i1", " PAS-1 ", "mine", 2],
        ["i2", "", "mine", 1],
        ["i3", "PAS-3", "other", 0],
      ] as const) {
        yield* insertWorkItemSteps(q, id, at);
        yield* q.exec(
          q.orm
            .update(workItem)
            .set({ linearIdentifier: identifier, sessionKey: session })
            .where(eq(workItem.id, id)),
        );
      }
      yield* q.exec(
        q.orm.insert(run).values(
          ["i1", "i3"].map((itemId) => ({
            id: `run-${itemId}`,
            itemId,
            kind: "implement",
            agent: "cursor",
            status: "ended",
            createdAt: 0,
            updatedAt: 0,
          })),
        ),
      );
    });
    const alias = (kind: "runs" | "sessions" | "verdicts", id: string, scope?: string[]) =>
      db.run((q) => resolveDashboardAliasSteps(q, kind, id, scope));
    expect(await alias("runs", "run-i1")).toBe("PAS-1");
    expect(await alias("runs", "run-i3", ["mine"])).toBeNull();
    expect(await alias("sessions", "mine")).toBe("i2");
    expect(await alias("sessions", "mine", [])).toBeNull();
    expect(await alias("verdicts", "PAS-3")).toBe("PAS-3");
    expect(await alias("verdicts", "PAS-3", ["mine"])).toBeNull();
    expect(await alias("verdicts", "run-i1", ["mine"])).toBe("PAS-1");
  });
});

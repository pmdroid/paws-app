import { expect, test } from "bun:test";
import { getTableColumns, getTableName, sql } from "drizzle-orm";
import {
  beginImplementRun,
  getWorkItem,
  insertQueuedItem,
  pgSchema,
  readableRows,
  recordRunnerHostStatusSteps,
  recoverOnStartup,
  saveVmHostSteps,
  storedRow,
  StoredStateError,
  type Db,
} from "../src/db";
import { recordIssueVmSteps, setIssueVmStateSteps } from "../src/issue-vm";
import { createLiveStatusProvider } from "../src/dashboard/src/live/provider";
import { setJournalSink } from "../src/journal";
import { issueVmReconciler } from "../src/runner-cli/daemon";
import {
  createFakeIssueVmDiskHelper,
  createFakeIssueVmUnits,
  issueVmDisks,
  type IssueVmHostView,
} from "../src/runner-daemon";
import { handleRestart } from "../src/restart";
import { handleVmHostRunnerRequest } from "../src/vm-hosts";
import { schemaTables } from "./fixtures/state-columns";
import { tempHome } from "./helpers";
import { rows, tempStore } from "./pglite";
import { seed, withoutForeignKeys } from "./pglite-fixtures";
import { workspaceWithRunners } from "./runner-slot-fixture";

const { workItem } = pgSchema;
const GIB = 1024 ** 3;

const failure = (run: () => unknown): StoredStateError => {
  try {
    run();
  } catch (error) {
    if (error instanceof StoredStateError) return error;
    throw error;
  }
  throw new Error("The row was accepted.");
};

async function wrongWord<T>(run: (db: Db) => Promise<T>): Promise<T> {
  const { db, close } = await tempStore();
  try {
    await withoutForeignKeys(db);
    return await run(db);
  } finally {
    await close();
  }
}

/* Why: Only a database without its CHECKs can hold such a word, as after a restore or a change by hand. */
async function withoutLists(db: Db, table: string) {
  const checks = await rows<{ name: string }>(
    db,
    sql`SELECT conname AS name FROM pg_constraint WHERE contype = 'c' AND conrelid = ${table}::regclass`,
  );
  for (const { name } of checks)
    await rows(
      db,
      sql`ALTER TABLE ${sql.identifier(table)} DROP CONSTRAINT ${sql.identifier(name)}`,
    );
}

async function journaled<T>(run: () => Promise<T>): Promise<{ result: T; lines: string[] }> {
  const lines: string[] = [];
  const restore = setJournalSink((line) => lines.push(line));
  try {
    return { result: await run(), lines };
  } finally {
    restore();
  }
}

const item = { state: "running", delivery: "merge", title: "A secret plan" } as const;
const only = ["state", "delivery"] as const;

test("a row with known words comes back as the same object", () => {
  expect(storedRow(workItem, item, "PAS-1", only)).toBe(item);
});

test("an empty column passes where the database allows it", () => {
  const row = { handledAt: null, outcome: null };
  expect(storedRow(pgSchema.issueProviderEvent, row, 1, ["outcome"])).toBe(row);
});

test.each<[string, Record<string, unknown>, string]>([
  ["an unknown word", { ...item, state: "runing" }, 'state "runing"'],
  [
    "two unknown words",
    { ...item, state: "runing", delivery: "by-hand" },
    'state "runing", delivery "by-hand"',
  ],
  ["null in a column that needs a word", { ...item, state: null }, "state null"],
  ["a missing column", { delivery: "merge", title: "A secret plan" }, "state undefined"],
  ["a long word", { ...item, state: "x".repeat(200) }, `state "${"x".repeat(40)}"`],
])("%s is one error with the names of the database", (_name, row, words) => {
  const error = failure(() => storedRow(workItem, row, "PAS-1", only));
  expect(error).toMatchObject({ table: "work_item", key: "PAS-1" });
  expect(error.message).toBe(`work_item PAS-1 holds a word this Paws doesn't know: ${words}`);
});

test("the column names are the ones of the database", () => {
  const row = { sourceKind: "nowhere" };
  const table = schemaTables.find((each) =>
    Object.entries(getTableColumns(each)).some(
      ([key, { name, enumValues }]) => enumValues && key !== name,
    ),
  )!;
  const [field, column] = Object.entries(getTableColumns(table)).find(
    ([key, { name, enumValues }]) => enumValues && key !== name,
  )!;
  const error = failure(() =>
    storedRow(table, { ...row, [field]: "nowhere" } as never, 7, [field] as never),
  );
  expect(error.words).toEqual([{ column: column.name, word: '"nowhere"' }]);
});

test("each table's check covers exactly its columns with a list", () => {
  let checked = 0;
  for (const table of schemaTables) {
    const columns = Object.values(getTableColumns(table)).filter((column) => column.enumValues);
    if (columns.length === 0) {
      expect(storedRow(table, {}, "none")).toEqual({});
      continue;
    }
    const wrong = Object.fromEntries(
      Object.keys(getTableColumns(table)).map((field) => [field, "no such word"]),
    );
    const error = failure(() => storedRow(table, wrong as never, "wrong"));
    expect([getTableName(table), error.words.map(({ column }) => column).sort()]).toEqual([
      getTableName(table),
      columns.map((column) => column.name).sort(),
    ]);
    checked += columns.length;
  }
  expect(checked).toBeGreaterThan(100);
});

test("a list leaves out only the row with the wrong word, and another error goes on", () => {
  const list = [{ state: "running" }, { state: "runing" }, { state: "queued" }];
  const read = (row: (typeof list)[number]) => storedRow(workItem, row, "row", ["state"]);
  expect(readableRows(list, read, "test")).toEqual([list[0]!, list[2]!]);
  expect(() =>
    readableRows(
      list,
      () => {
        throw new TypeError("a fault");
      },
      "test",
    ),
  ).toThrow("a fault");
});

test("an item with a wrong state can't be read alone, and the board shows the others and says so once", () =>
  wrongWord(async (db) => {
    // Why: Paws reports a row once per process, and CI runs a changed test three times in one.
    const word = `runing-${crypto.randomUUID()}`.slice(0, 20);
    for (const id of ["PAS-1", "PAS-2"])
      await insertQueuedItem(db, { id, key: id, title: id, now: 1 } as never);
    await withoutLists(db, "work_item");
    await rows(db, sql`UPDATE work_item SET state = ${word} WHERE id = 'PAS-1'`);
    await expect(getWorkItem(db, "PAS-1")).rejects.toThrow(
      `work_item PAS-1 holds a word this Paws doesn't know: state "${word}"`,
    );
    const provider = createLiveStatusProvider(db);
    const { result, lines } = await journaled(async () => [
      await provider.issues(),
      await provider.issues(),
    ]);
    for (const shown of result) {
      expect(JSON.stringify(shown)).toContain("PAS-2");
      expect(JSON.stringify(shown)).not.toContain("PAS-1");
    }
    expect(lines.filter((line) => line.includes(word))).toHaveLength(1);
  }));

test("recovery goes on with the other items, and the count before a restart fails", () =>
  wrongWord(async (db) => {
    for (const id of ["PAS-3", "PAS-4"]) {
      await insertQueuedItem(db, { id, key: id, title: id, now: 1 } as never);
      await beginImplementRun(db, id, 1);
    }
    const { workspace, userId } = await workspaceWithRunners(db);
    await withoutLists(db, "work_item");
    await rows(db, sql`UPDATE work_item SET delivery = 'by-hand' WHERE id = 'PAS-3'`);

    const count = handleRestart(
      new Request("http://127.0.0.1/api/settings/restart", {
        headers: { "x-paws-csrf": "token", origin: "http://127.0.0.1" },
      }),
      {
        store: db,
        instanceId: "one",
        mayRestart: async () => true,
        restart: () => {},
        csrfToken: "token",
        now: () => 5,
        principal: { workspaceId: workspace.id, userId } as Parameters<
          typeof handleRestart
        >[1]["principal"],
      },
    );
    await expect(count).rejects.toThrow('delivery "by-hand"');

    await recoverOnStartup(db, 10);
    expect(await getWorkItem(db, "PAS-4")).toMatchObject({ state: "recovering", version: 2 });
    expect(await rows(db, sql`SELECT state, delivery FROM work_item WHERE id = 'PAS-3'`)).toEqual([
      { state: "running", delivery: "by-hand" },
    ]);
  }));

test("a VM host gets no list while one of its VMs has a wrong state, and it removes no disk", () =>
  wrongWord(async (db) => {
    const [HOST, GOOD, WRONG] = [
      "01JRRNNER0000000000000000A",
      "01JVM00000000000000000000A",
      "01JVM00000000000000000000B",
    ] as const;
    await seed(db, (q) =>
      q.orm.insert(q.t.runner).values({
        id: HOST,
        workspaceId: "acme",
        ownerUserId: "ada",
        name: "goldbox",
        status: "active",
        createdAt: 0,
      }),
    );
    await db.run((q) =>
      recordRunnerHostStatusSteps(q, HOST, { cpuCount: 20, memoryTotalBytes: 121 * GIB }, 1),
    );
    await db.run((q) => saveVmHostSteps(q, { runnerId: HOST, updatedAt: 1, updatedBy: "ada" }));
    for (const id of [GOOD, WRONG]) {
      await db.run((q) =>
        recordIssueVmSteps(q, {
          id,
          workspaceId: "acme",
          itemId: `item-${id}`,
          memberUserId: "ada",
          provider: "host",
          hostRunnerId: HOST,
          now: 1,
        }),
      );
      await db.run((q) => setIssueVmStateSteps(q, { id, generation: 0, state: "awake", now: 2 }));
    }
    let clock = 100;
    let asked = 0;
    const daemon = {
      async issueVmHost(running: string[], _failures?: unknown[], disks?: string[]) {
        asked += 1;
        const response = await handleVmHostRunnerRequest(
          new Request("https://runner.paws.test/v1/issue-vms", {
            method: "POST",
            body: JSON.stringify({ running, ...(disks ? { disks } : {}) }),
          }),
          HOST,
          db,
          () => clock,
        );
        return (await response!.json()) as IssueVmHostView;
      },
    };
    const units = createFakeIssueVmUnits();
    const disks = issueVmDisks(
      createFakeIssueVmDiskHelper({ poolBytes: 200 * GIB, baseBytes: 8 * GIB }).helper,
    );
    const size = { diskGb: 30, memoryGb: 4 };
    for (const id of [GOOD, WRONG]) await disks.clone(id, size);
    const held = async () => (await disks.list()).map((disk) => disk.id).sort();
    const removed: string[] = [];
    const tick = issueVmReconciler(daemon, units.units, () => (clock += 30_000), tempHome(), {
      ...disks,
      remove: async (ids) => {
        removed.push(...ids);
        return disks.remove(ids);
      },
    });

    await withoutLists(db, "issue_vm");
    await rows(db, sql`UPDATE issue_vm SET state = 'awakee' WHERE id = ${WRONG}`);
    await expect(daemon.issueVmHost([])).rejects.toThrow(
      `issue_vm ${WRONG} holds a word this Paws doesn't know: state "awakee"`,
    );
    const { lines } = await journaled(tick);
    expect(asked).toBe(2);
    expect(lines.join("\n")).toContain("awakee");
    expect(removed).toEqual([]);
    expect(await held()).toEqual([GOOD, WRONG]);

    await rows(db, sql`UPDATE issue_vm SET state = 'deleted' WHERE id = ${WRONG}`);
    await tick();
    expect(removed).toEqual([WRONG]);
    expect(await held()).toEqual([GOOD]);
  }));

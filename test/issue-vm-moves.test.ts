import { afterEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  claimIssueVmCreateSteps,
  deleteLateIssueVmSteps,
  insertIssueVmSteps,
  ISSUE_VM_EDGES,
  ISSUE_VM_STATES,
  issueVmByIdSteps,
  moveFailedIssueVmToDeletingSteps,
  moveIssueVmSteps,
  updateLiveIssueVmStateSteps,
  type Db,
  type IssueVmState,
  type Q,
  type Steps,
} from "../src/db";
import { createHostIssueVmDriver, setIssueVmStateSteps } from "../src/issue-vm";
import { setJournalSink } from "../src/journal";
import { tempStore } from "./pglite";
import { seed, withoutForeignKeys } from "./pglite-fixtures";

const NOW = Date.UTC(2026, 10, 10);
const GENERATION = 3;
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function world() {
  const { db, close } = await tempStore();
  cleanups.push(close);
  await withoutForeignKeys(db);
  const lines: string[] = [];
  cleanups.push(setJournalSink((line) => lines.push(line)));
  return { db, lines };
}

let made = 0;
async function vm(db: Db, state: IssueVmState, deletedAt = state === "deleted" ? NOW : null) {
  const id = `vm-${(made += 1)}`;
  await db.run((q) =>
    insertIssueVmSteps(q, {
      id,
      workspaceId: "acme",
      itemId: `item-${id}`,
      memberUserId: "ada",
      provider: "host",
      hostRunnerId: "host",
      now: NOW,
    }),
  );
  await seed(db, (q) =>
    q.orm
      .update(q.t.issueVm)
      .set({ state, deletedAt, generation: GENERATION, want: "asleep" })
      .where(eq(q.t.issueVm.id, id)),
  );
  return id;
}

const row = async (db: Db, id: string) => (await db.run((q) => issueVmByIdSteps(q, id)))!;

type Move = { id: string; generation: number; now: number };
type Writer = {
  name: string;
  leaves: readonly IssueVmState[];
  to: readonly IssueVmState[];
  logs: boolean;
  write(q: Q, move: Move, to: IssueVmState): Steps<unknown>;
};

const LIVE: readonly IssueVmState[] = ["creating", "awake", "asleep", "unknown", "deleting"];
const WRITERS: Writer[] = [
  {
    name: "updateLiveIssueVmStateSteps",
    leaves: LIVE,
    to: ISSUE_VM_STATES,
    logs: true,
    write: (q, move, state) => updateLiveIssueVmStateSteps(q, { ...move, state }),
  },
  {
    name: "moveIssueVmSteps",
    leaves: LIVE,
    to: ISSUE_VM_STATES,
    logs: true,
    write: (q, move, state) => moveIssueVmSteps(q, { ...move, set: { state } }),
  },
  {
    name: "moveFailedIssueVmToDeletingSteps",
    leaves: ["failed"],
    to: ["deleting"],
    logs: true,
    write: (q, move) => moveFailedIssueVmToDeletingSteps(q, move),
  },
  {
    name: "claimIssueVmCreateSteps",
    leaves: ["creating"],
    to: ["deleted"],
    logs: false,
    write: (q, move) => claimIssueVmCreateSteps(q, { ...move, deadlineAt: NOW + 1 }),
  },
];

test("a VM that is being deleted or has ended never becomes live again", () => {
  expect(ISSUE_VM_EDGES.deleting).toEqual(["deleted"]);
  expect(ISSUE_VM_EDGES.failed).toEqual(["deleting"]);
  expect(ISSUE_VM_EDGES.deleted).toEqual(["deleting"]);
});

describe.each(WRITERS)("$name", ({ leaves, to: targets, logs, write }) => {
  const pairs = ISSUE_VM_STATES.flatMap((from) => targets.map((to) => ({ from, to })));

  test("writes the listed moves and refuses every other one", async () => {
    const { db, lines } = await world();
    for (const { from, to } of pairs) {
      const id = await vm(db, from);
      const before = await row(db, id);
      lines.length = 0;
      await db.run((q) => write(q, { id, generation: GENERATION, now: NOW + 1 }, to));
      const after = await row(db, id);
      const moves = leaves.includes(from) && ISSUE_VM_EDGES[from].includes(to);
      if (moves)
        expect({ from, ...after }).toMatchObject({
          from,
          state: to,
          stateAt: NOW + 1,
          deletedAt: to === "deleted" ? NOW + 1 : null,
        });
      else expect(after).toEqual(before);
      expect({ from, to, lines }).toEqual({
        from,
        to,
        lines: moves || !logs ? [] : [`issue_vm_move_refused vm=${id} from=${from} to=${to}`],
      });
    }
  });

  test("an answer of an older generation changes nothing", async () => {
    const { db } = await world();
    for (const { from, to } of pairs) {
      const id = await vm(db, from);
      const before = await row(db, id);
      await db.run((q) => write(q, { id, generation: GENERATION - 1, now: NOW + 1 }, to));
      expect(await row(db, id)).toEqual(before);
    }
  });
});

test("a VM that shows up late is deleted again, and a live one keeps its state", async () => {
  const { db } = await world();
  const late = async (from: IssueVmState, deletedAt: number | null) => {
    const id = await vm(db, from, deletedAt);
    const before = await row(db, id);
    await db.run((q) => deleteLateIssueVmSteps(q, { id, now: NOW + 1 }));
    return { before, after: await row(db, id) };
  };
  for (const from of ["creating", "awake", "asleep", "unknown"] as const) {
    const { before, after } = await late(from, null);
    expect(after).toEqual(before);
  }
  for (const from of ["deleting", "failed"] as const) {
    const { before, after } = await late(from, null);
    expect(after).toEqual({ ...before, generation: GENERATION + 1 });
  }
  for (const from of ["deleted", "failed"] as const)
    expect((await late(from, NOW)).after).toMatchObject({
      state: "deleting",
      deletedAt: null,
      generation: GENERATION + 1,
    });
});

test("a refused answer leaves the awake time of a live VM open", async () => {
  const { db } = await world();
  const id = await vm(db, "asleep");
  const set = (state: IssueVmState, generation: number) =>
    db.run((q) => setIssueVmStateSteps(q, { id, generation, state, now: NOW + 1 }));
  expect(await set("awake", GENERATION)).toEqual({ ok: true });
  expect(await set("deleted", GENERATION - 1)).toEqual({
    ok: false,
    reason: "refused",
    state: "awake",
  });
  const intervals = await db.run((q) => q.all(q.orm.select().from(q.t.issueVmAwake)));
  expect(intervals).toMatchObject([{ issueVmId: id, endedAt: null }]);
});

test("a delete on a VM host moves only the VM that its caller saw", async () => {
  const { db, lines } = await world();
  const driver = createHostIssueVmDriver({ store: db, now: () => NOW + 1 });
  // Why: The host has no runner record, so its VM is gone and the delete ends without a report.
  const call = (generation: number) => ({ generation, signal: new AbortController().signal });
  const remove = async (from: IssueVmState) => {
    const id = await vm(db, from);
    await driver.delete(id, call(GENERATION));
    return (await row(db, id)).state;
  };
  expect(await remove("awake")).toBe("deleting");
  expect(await remove("deleting")).toBe("deleting");
  expect(await remove("failed")).toBe("failed");

  const newer = await vm(db, "awake");
  const before = await row(db, newer);
  await expect(driver.delete(newer, call(GENERATION - 1))).rejects.toThrow("changed before");
  expect(await row(db, newer)).toEqual(before);
  expect(lines).toEqual([]);
});

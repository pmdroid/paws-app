import { afterEach, expect, test } from "bun:test";
import { applyWorkCommand, openPostgres, postgresDb, type Db } from "../src/db";
import { TEST_AGENTS, TEST_SIGN_INS } from "./agent-facts";
import { TEST_INFERENCE } from "./inference-catalogue";
import { MODEL, modelWorld, slowAnswer, type Work } from "./model-proxy-world";
import { pgliteServer } from "./pglite";
import { seed } from "./pglite-fixtures";
import { TEST_VMS } from "./vm-providers";
import { waitFor } from "./wait-for";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const body = JSON.stringify({ model: MODEL, messages: [] });
const at = (work: Work) => `/v1/runs/${work.runId}/1/model/chat/completions`;

/* Why: Like a server that lost its power. Nothing it still wants to write reaches the database. */
function powered(db: Db) {
  let state: boolean | "hangs" = true;
  let back = Promise.withResolvers<void>();
  const check = async () => {
    if (state === "hangs") await back.promise;
    if (!state) throw new Error("This server is off.");
  };
  const wrapped: Db = {
    ...db,
    run: (steps) => check().then(() => db.run(steps)),
    transaction: (steps) => check().then(() => db.transaction(steps)),
  };
  const turn = (value: typeof state) => {
    state = value;
    back.resolve();
    back = Promise.withResolvers();
  };
  return { db: wrapped, turn };
}

async function servers() {
  const postgres = await pgliteServer();
  cleanups.push(postgres.close);
  const connection = () => {
    const client = openPostgres(postgres.url);
    cleanups.push(() => client.$client.close());
    return postgresDb(client, TEST_AGENTS, TEST_VMS, TEST_SIGN_INS, undefined, TEST_INFERENCE);
  };
  const answers: ReturnType<typeof slowAnswer>[] = [];
  const w = await modelWorld(postgres.store, {
    answer(...got) {
      const slow = slowAnswer();
      answers.push(slow);
      return slow.answer(...got);
    },
  });
  cleanups.push(w.close);
  const work = await w.startWork();
  const open = async (port: number) => {
    const count = answers.length;
    const call = w.open(at(work), { grant: work.grant, body }, port);
    call.answered.catch(() => undefined);
    call.outgoing.on("error", () => undefined);
    call.outgoing.end(body);
    await waitFor(() => answers.length > count);
    const slow = answers[count]!;
    await slow.started;
    slow.send("part");
    await waitFor(() => call.pieces.length > 0);
    return { call, slow };
  };
  return { w, connection, open };
}

test("when a server stops mid-answer, another one closes its row once", async () => {
  const { w, connection, open } = await servers();
  const power = powered(connection());
  const first = await w.server("first", { db: power.db, limits: { seenMs: 20 } });
  const { call, slow } = await open(first.port);
  await waitFor(async () => {
    const [row] = await w.rows();
    return row!.seenAt > row!.startedAt;
  });
  const limits = { seenMs: 20 };
  await w.server("second", { db: connection(), limits });
  await w.server("third", { db: connection(), limits });
  expect(await w.rows()).toMatchObject([{ state: "open" }]);

  power.turn(false);
  // Why: This is the row as it is a minute after the server's last sign of life.
  await seed(w.db, (q) => q.orm.update(q.t.modelCall).set({ seenAt: Date.now() - 61_000 }));
  await waitFor(async () => (await w.rows())[0]?.state === "unknown");
  const closed = await w.rows();
  expect(closed).toHaveLength(1);

  power.turn(true);
  slow.end();
  await waitFor(() => call.state.closed);
  await first.stop();
  expect(await w.rows()).toEqual(closed);
  expect(w.logged.filter((line) => line.includes("closed without their server"))).toEqual([
    "model calls closed without their server count=1",
  ]);
});

test.each(["dashboard", "linear"] as const)(
  "Stop from %s ends the open calls of every server",
  async (source) => {
    const { w, connection, open } = await servers();
    const first = await w.server("first", { db: connection() });
    const second = await w.server("second", { db: connection() });
    const calls = [await open(first.port), await open(second.port)];
    const stop = { type: "stop", itemId: "item", requestedAt: Date.now(), source } as const;
    expect(await applyWorkCommand(connection(), stop)).toMatchObject({ applied: true });
    for (const { call, slow } of calls) {
      await slow.aborted;
      await waitFor(() => call.state.closed);
    }
    await waitFor(async () => (await w.rows()).every(({ state }) => state === "cut"));
    expect(await w.rows()).toHaveLength(2);
  },
);

test.each([
  ["fails", false],
  ["hangs", "hangs"],
] as const)(
  "a server whose database %s ends its calls, and takes new ones later",
  async (_, off) => {
    const { w, connection, open } = await servers();
    const power = powered(connection());
    const server = await w.server("first", { db: power.db });
    const { call, slow } = await open(server.port);
    power.turn(off);
    await slow.aborted;
    await waitFor(() => call.state.closed);
    power.turn(true);
    const next = await open(server.port);
    const stop = { type: "stop", itemId: "item", requestedAt: Date.now() } as const;
    await applyWorkCommand(connection(), { ...stop, source: "dashboard" });
    await next.slow.aborted;
  },
);

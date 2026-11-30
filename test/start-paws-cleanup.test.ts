import { afterEach, expect, spyOn, test } from "bun:test";
import * as db from "../src/db";
import { applyWorkItemEvent, databaseProbeSteps, onCommittedTransition, type Db } from "../src/db";
import * as linear from "../src/linear";
import * as server from "../src/server";
import { startPaws } from "../src/index";
import { migratedHome } from "./helpers";
import { insertWorkItem } from "./pglite-fixtures";
import { tempStore } from "./pglite";

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const done of cleanup.splice(0).reverse()) await done();
});

async function transitionsSeenAfter(start: () => Promise<unknown>) {
  const seen: string[] = [];
  const restore = onCommittedTransition((transition) => seen.push(transition.itemId));
  const store = await tempStore();
  try {
    const outcome = await start().then(
      () => null,
      (error: unknown) => error,
    );
    await insertWorkItem(store.db, "PAS-1");
    await applyWorkItemEvent(store.db, "PAS-1", "dispatched");
    return { seen, outcome };
  } finally {
    restore();
    await store.close();
  }
}

function observeServer() {
  const started: Bun.Server<undefined>[] = [];
  const real = server.startServer;
  const spy = spyOn(server, "startServer").mockImplementation((options) => {
    const value = real(options);
    started.push(value);
    return value;
  });
  cleanup.push(() => spy.mockRestore());
  return started;
}

test("stop removes the transition listener startPaws installed", async () => {
  const home = await migratedHome();
  const { seen, outcome } = await transitionsSeenAfter(async () => {
    const paws = await startPaws({ PAWS_HOME: home, PAWS_PORT: "0" });
    await paws.stop();
  });
  expect(outcome).toBeNull();
  expect(seen).toEqual(["PAS-1"]);
});

test("a startLoops failure stops the server and closes the database before rejecting", async () => {
  const started = observeServer();
  let store: Db | undefined;
  const spy = spyOn(db, "startLoops").mockImplementation(async (input) => {
    store = input.store;
    throw new Error("fake startLoops failure");
  });
  cleanup.push(() => spy.mockRestore());
  const home = await migratedHome();
  const { seen, outcome } = await transitionsSeenAfter(() =>
    startPaws({ PAWS_HOME: home, PAWS_PORT: "0" }),
  );
  expect(String(outcome)).toContain("fake startLoops failure");
  expect(seen).toEqual(["PAS-1"]);
  expect(spy).toHaveBeenCalledTimes(1);
  await expect(store!.run(databaseProbeSteps)).rejects.toThrow();
  expect(started).toHaveLength(1);
  await expect(fetch(new URL("/healthz", started[0]!.url))).rejects.toThrow();
});

test("a Linear start failure stops the server and closes the database before rejecting", async () => {
  const started = observeServer();
  let store: Db | undefined;
  const real = linear.openLinear;
  const spy = spyOn(linear, "openLinear").mockImplementation(async (options) => {
    store = options.store;
    const opened = await real(options);
    opened.start = () => Promise.reject(new Error("fake Linear start failure"));
    return opened;
  });
  cleanup.push(() => spy.mockRestore());
  await expect(startPaws({ PAWS_HOME: await migratedHome(), PAWS_PORT: "0" })).rejects.toThrow(
    "fake Linear start failure",
  );
  expect(spy).toHaveBeenCalledTimes(1);
  await expect(store!.run(databaseProbeSteps)).rejects.toThrow();
  expect(started).toHaveLength(1);
  await expect(fetch(new URL("/healthz", started[0]!.url))).rejects.toThrow();
});

test("a server start failure closes the database before rejecting", async () => {
  let store: Db | undefined;
  const spy = spyOn(server, "startServer").mockImplementation((options) => {
    store = options?.store;
    throw new Error("fake server start failure");
  });
  cleanup.push(() => spy.mockRestore());
  const home = await migratedHome();
  const { seen, outcome } = await transitionsSeenAfter(() =>
    startPaws({ PAWS_HOME: home, PAWS_PORT: "0" }),
  );
  expect(String(outcome)).toContain("fake server start failure");
  expect(seen).toEqual(["PAS-1"]);
  await expect(store!.run(databaseProbeSteps)).rejects.toThrow();
});

import { expect, test } from "bun:test";
import { sourceTestFixture } from "./source-test-fixture";

function fakeStore(id: string, closed: string[]) {
  return {
    async close() {
      closed.push(id);
    },
  };
}

test("a late source store closes without replacing the next test's store", async () => {
  const closed: string[] = [];
  const opening = Promise.withResolvers<ReturnType<typeof fakeStore>>();
  const next = fakeStore("next", closed);
  let first = true;
  const fixture = sourceTestFixture(async () => {
    if (!first) return next;
    first = false;
    return opening.promise;
  });
  const late = fixture.start();
  await fixture.stop([]);
  expect(await fixture.start()).toBe(next);
  opening.resolve(fakeStore("late", closed));
  expect(await late).toBeUndefined();
  expect(closed).toEqual(["late"]);
  await fixture.stop([]);
  expect(closed).toEqual(["late", "next"]);
});

test("teardown during seeding leaves the store open until seeding finishes", async () => {
  const closed: string[] = [];
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const fixture = sourceTestFixture(async () => fakeStore("seeding", closed));
  const starting = fixture.start(async () => {
    entered.resolve();
    await release.promise;
  });
  await entered.promise;
  try {
    await fixture.stop([]);
    expect(closed).toEqual([]);
  } finally {
    release.resolve();
  }
  expect(await starting).toBeUndefined();
  expect(closed).toEqual(["seeding"]);
});

test("teardown releases blocked work and stops all services before closing even on failure", async () => {
  const order: string[] = [];
  const fixture = sourceTestFixture(async () => fakeStore("close", order));
  await fixture.start();
  fixture.releaseOnStop(() => order.push("release"));
  await expect(
    fixture.stop([
      {
        async stop() {
          order.push("first");
          throw new Error("failed");
        },
      },
      {
        async stop() {
          order.push("second");
        },
      },
    ]),
  ).rejects.toThrow("Could not stop source services");
  expect(order).toEqual(["release", "first", "second", "close"]);
});

test("a test ending during a mirror call finishes its final read before store reuse", async () => {
  const order: string[] = [];
  const fixture = sourceTestFixture(async () => fakeStore("close", order));
  await fixture.start();
  const gate = Promise.withResolvers<void>();
  fixture.releaseOnStop(gate.resolve);
  const running = fixture.run(async () => {
    await gate.promise;
    order.push("read");
  });
  await fixture.stop([]);
  await running;
  expect(order).toEqual(["read", "close"]);
});

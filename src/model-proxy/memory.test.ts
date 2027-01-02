import { expect, test } from "bun:test";
import { createRequestMemory, type RequestHold } from ".";

let collected = 0;
const memoryOf = (limit: number) => createRequestMemory({ limit, collect: () => collected++ });

test("a request over the budget is refused, and fits after the first is released", () => {
  const memory = memoryOf(1_000);
  const body = new Uint8Array(300);
  const first = memory.hold(300) as RequestHold;
  expect([memory.hold(300), memory.hold(501), collected]).toEqual(["busy", "too-large", 0]);
  first.release(body);
  first.release(body);
  expect(body.byteLength).toBe(0);
  expect(() => first.check(new Uint8Array(), () => null)).toThrow();
  const [pooled, samePool] = [Buffer.from("body"), Buffer.from("other")];
  (memory.hold(500) as RequestHold).release(pooled);
  expect(String(samePool)).toBe("other");
  expect(memory.hold(500)).toBeObject();
  expect(memory.hold(1)).toBe("busy");
});

test("what a check leaves counts until a collection, which runs only when the room is needed", () => {
  collected = 0;
  const hold = memoryOf(1_000).hold(50) as RequestHold;
  const body = new Uint8Array(50);
  for (const times of [0, 0, 0, 0, 1]) {
    expect(hold.check(body, () => "done")).toBe("done");
    expect(collected).toBe(times);
  }
  expect(hold.check(body, (take) => take(1))).toBe("too-large");
  expect(() => hold.check(new Uint8Array(51), () => null)).toThrow();
});

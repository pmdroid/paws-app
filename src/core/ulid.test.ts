import { expect, test } from "bun:test";
import { ULID_PATTERN, ulid } from ".";

const CROCKFORD = /^[0-9A-HJKMNP-TV-Z]{26}$/;

test("a ulid is 26 Crockford base32 characters", () => {
  for (const now of [0, 1, Date.UTC(2026, 10, 30), 2 ** 48 - 1]) {
    const id = ulid(now);
    expect(id).toMatch(CROCKFORD);
    expect(id).toMatch(ULID_PATTERN);
  }
  expect(ulid(0).slice(0, 10)).toBe("0000000000");
  expect(ulid(2 ** 48 - 1).slice(0, 10)).toBe("7ZZZZZZZZZ");
});

test("the time prefix orders ulids by creation time", () => {
  const times = [0, 1, 31, 32, 1_000, Date.UTC(2026, 10, 30), Date.UTC(2026, 10, 30) + 1];
  const ids = times.map((now) => ulid(now));
  expect([...ids].sort()).toEqual(ids);
  expect(new Set(ids.map((id) => id.slice(0, 10))).size).toBe(times.length);
});

test("ulids made within one millisecond share the prefix and differ", () => {
  const now = Date.UTC(2026, 10, 30);
  const ids = Array.from({ length: 1_000 }, () => ulid(now));
  expect(new Set(ids).size).toBe(ids.length);
  expect(new Set(ids.map((id) => id.slice(0, 10))).size).toBe(1);
});

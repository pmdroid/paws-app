import { expect, test } from "bun:test";
import { linearIssueRef } from "./identity";
import {
  closesIssue,
  PAWS_KEY_MAX,
  pawsKey,
  pawsKeyPrefixCandidates,
  pullRequestTitleFor,
  WORK_KEY_FORMAT,
  workKeyPrefix,
} from "./paws-key";

test("a Paws key is the prefix and the counter, in the format Hoot accepts", () => {
  expect(pawsKey("PAWS", 1)).toBe("PAWS-1");
  expect(pawsKey("PAWS_2", 42)).toBe("PAWS_2-42");
  expect(WORK_KEY_FORMAT.test(pawsKey("PAWS", PAWS_KEY_MAX))).toBe(true);
  expect(() => pawsKey("PAWS", 0)).toThrow();
  expect(() => pawsKey("PAWS", PAWS_KEY_MAX + 1)).toThrow();
  expect(() => pawsKey("paws", 1)).toThrow();
  expect(() => pawsKey("PAWS-X", 1)).toThrow();
});

test("prefix candidates start with the preferred prefix and stay within 32 characters", () => {
  const first = [...take(pawsKeyPrefixCandidates("PAWS"), 3)];
  expect(first).toEqual(["PAWS", "PAWS_2", "PAWS_3"]);
  const long = "A".repeat(32);
  for (const prefix of take(pawsKeyPrefixCandidates(long), 12)) {
    expect(prefix.length).toBeLessThanOrEqual(32);
    expect(WORK_KEY_FORMAT.test(`${prefix}-1`)).toBe(true);
  }
  expect(workKeyPrefix("PAS-123")).toBe("PAS");
  expect(workKeyPrefix("PAWS_2-7")).toBe("PAWS_2");
  expect(workKeyPrefix("nodash")).toBeNull();
});

test("only work from Linear carries a closing line; work with a Paws key never does", () => {
  const linear = linearIssueRef("issue-1", "PAS-1");
  expect(closesIssue({ issue: linear, linearIdentifier: "PAS-1" })).toBe(true);
  expect(closesIssue({ issue: null, linearIdentifier: "PAS-1" })).toBe(true);
  expect(closesIssue({ pawsKey: "PAWS-1", issue: null, linearIdentifier: null })).toBe(false);
  expect(closesIssue({ pawsKey: "PAWS-1", issue: linear, linearIdentifier: "PAS-1" })).toBe(false);
  expect(closesIssue({ issue: null, linearIdentifier: null })).toBe(false);
  expect(
    closesIssue({
      issue: { provider: "fixture", externalId: "x", key: "FX-1" },
      linearIdentifier: null,
    }),
  ).toBe(false);
});

test("a pull request for work with a Paws key names the key once in its title", () => {
  expect(pullRequestTitleFor({ pawsKey: null }, "Sort widgets")).toBe("Sort widgets");
  expect(pullRequestTitleFor({ pawsKey: "PAWS-3" }, "Sort widgets")).toBe("Sort widgets (PAWS-3)");
  expect(pullRequestTitleFor({ pawsKey: "PAWS-3" }, "Sort widgets (PAWS-3)")).toBe(
    "Sort widgets (PAWS-3)",
  );
  expect(pullRequestTitleFor({ pawsKey: "PAWS-3" }, "PAWS-30 follow-up")).toBe(
    "PAWS-30 follow-up (PAWS-3)",
  );
  expect(pullRequestTitleFor({ pawsKey: "PAWS-3" }, "  ")).toBe("PAWS-3");
});

function* take<T>(values: Iterable<T>, count: number): Generator<T> {
  if (count <= 0) return;
  let taken = 0;
  for (const value of values) {
    yield value;
    if (++taken >= count) return;
  }
}

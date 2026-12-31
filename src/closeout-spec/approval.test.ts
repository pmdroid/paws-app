import { expect, test } from "bun:test";
import { changesDigest } from "./approval";
import type { Approval, ChangedContent } from "./types";

const FILES: ChangedContent[] = [{ path: "src/auth/session.ts", content: "a1" }];
const asks = (...show: Approval["show"]): Approval => ({ question: "Is each change right?", show });
const LIST = { kind: "text", title: "Changed files", text: "src/auth/session.ts" } as const;

test("an approval lasts while the check, its request and the content of its files stay the same", () => {
  const digest = changesDigest("check-1", asks(LIST), FILES);
  expect(digest).toBeString();
  expect(changesDigest("check-1", asks(LIST), structuredClone(FILES))).toBe(digest!);
  for (const other of [
    changesDigest("check-2", asks(LIST), FILES),
    changesDigest("check-1", { ...asks(LIST), question: "Is this right?" }, FILES),
    changesDigest("check-1", asks({ ...LIST, text: "src/auth/login.ts" }), FILES),
    changesDigest("check-1", asks(LIST), [{ ...FILES[0]!, content: "b2" }]),
    changesDigest("check-1", asks(LIST), [...FILES, { ...FILES[0]!, path: "src/auth/login.ts" }]),
  ])
    expect(other).not.toBe(digest);
});

test("a text about one commit doesn't count, and a request with a preview or without files never lasts", () => {
  const digest = changesDigest("check-1", asks(LIST), FILES);
  const why = { kind: "text", title: "Why", text: "security-review was skipped." } as const;
  expect(changesDigest("check-1", asks(LIST, { ...why, once: true }), FILES)).toBe(digest!);
  expect(changesDigest("check-1", asks(LIST, why), FILES)).not.toBe(digest);
  expect(
    changesDigest("check-1", asks(LIST, { kind: "preview", title: "Try it" }), FILES),
  ).toBeUndefined();
  expect(changesDigest("check-1", asks(LIST), [])).toBeUndefined();
});

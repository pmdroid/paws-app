import { expect, test } from "bun:test";
import { boundRunnerError } from "./prompt-fit";

test("a runner error keeps its first 20 lines and counts the rest", () => {
  expect(boundRunnerError("one\ntwo")).toBe("one\ntwo");
  const text = Array.from({ length: 21 }, (_, line) => `line ${line}`).join("\n");
  expect(boundRunnerError(text).split("\n")).toEqual([
    ...text.split("\n").slice(0, 20),
    "[1 more line left out; the full text is in the run's transcript.]",
  ]);
});

import { expect, test } from "bun:test";
import { journalCaught } from "../core";
import { trackHostOperation } from "./index";

test("a failure inside a job names the job's work item, and the check beside it", async () => {
  const lines: string[] = [];
  const write = (line: string) => lines.push(line);
  const fail = (about?: Parameters<typeof journalCaught>[2]) =>
    journalCaught("gone", "read", about, undefined, write);
  await trackHostOperation(
    "job:run.reverify",
    async () => {
      await Promise.resolve();
      fail();
      fail({ check: "lint" });
      fail("another-item");
    },
    undefined,
    "item-715",
  );
  fail({ check: "lint" });
  expect(lines).toEqual([
    "catch item=item-715 operation=read error=gone",
    "catch item=item-715 check=lint operation=read error=gone",
    "catch item=another-item operation=read error=gone",
    "catch item=none check=lint operation=read error=gone",
  ]);
});

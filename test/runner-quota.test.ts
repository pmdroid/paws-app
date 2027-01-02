import { expect, test } from "bun:test";
import { usageLimitNotice } from "../src/core";

test("a usage-limit notice names the agent and the reset day and time", () => {
  expect(usageLimitNotice("Codex", Date.parse("2026-12-01T20:20:28.000Z"))).toBe(
    "Waiting for Codex: its usage limit is reached until Tue 1 Dec 20:20 UTC. Paws continues on its own when the quota is free again.",
  );
});

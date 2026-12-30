import { test } from "bun:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { probeRunnerBackend } from "./local/runner-backend";

test("in-turn Closeout checks wait for the runner's test permit", async () => {
  const root = mkdtempSync(join(tmpdir(), "paws-in-turn-permit-"));
  try {
    await probeRunnerBackend(root, (name, passed) => assert(passed, name), {
      testPermitsOnly: true,
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 90_000);

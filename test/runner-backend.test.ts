import { test } from "bun:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { probeRunnerBackend } from "./local/runner-backend";

test("remote agent bridge preserves canonical task state, questions and candidate identity", async () => {
  const root = mkdtempSync(join(tmpdir(), "paws-runner-backend-"));
  const observations: string[] = [];
  try {
    await probeRunnerBackend(root, (name, passed) => {
      assert(passed, name);
      observations.push(name);
    });
    assert.equal(observations.length, 52);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 420_000);

test("in-turn Closeout checks share the runner test permit", async () => {
  const root = mkdtempSync(join(tmpdir(), "paws-in-turn-permit-"));
  try {
    await probeRunnerBackend(root, (name, passed) => assert(passed, name), {
      testPermitsOnly: true,
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 90_000);

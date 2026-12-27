import { afterAll, beforeAll, test } from "bun:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  generateRunnerControlStartupTls,
  probeRunnerControlStartupMode,
  runnerControlStartupModes,
} from "./local/runner-control-startup";

const expected: Record<(typeof runnerControlStartupModes)[number], number> = {
  enabled: 6,
  disabled: 2,
  missing: 3,
  pending: 2,
  invalid: 1,
  remote: 5,
  "invalid-execution": 1,
  "transcripts-later": 1,
  proxy: 1,
};

let root = "";

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "paws-runner-startup-"));
  generateRunnerControlStartupTls(root);
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

const coreModes = [
  "enabled",
  "disabled",
  "remote",
  "invalid-execution",
  "proxy",
] as const satisfies readonly (typeof runnerControlStartupModes)[number][];

for (const mode of coreModes) {
  test(`startup in ${mode} mode rejects local execution and serves runner control over HTTPS`, async () => {
    const names: string[] = [];
    await probeRunnerControlStartupMode(root, mode, (name, passed) => {
      assert(passed, name);
      names.push(name);
    });
    assert.equal(names.length, expected[mode], names.join("\n"));
  }, 60_000);
}

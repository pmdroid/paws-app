import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { probeRunnerTaskAuthority } from "./local/runner-task-authority";

async function observationsFor(scenario: "paws" | "linear") {
  const root = mkdtempSync(join(tmpdir(), "paws-runner-task-authority-"));
  const observations: { name: string; passed: boolean; observed: unknown }[] = [];
  await probeRunnerTaskAuthority(
    root,
    (name, passed, observed) => observations.push({ name, passed, observed }),
    scenario,
  );
  writeFileSync(join(root, "observations.json"), JSON.stringify(observations, null, 2));
  console.log(`Evidence ${root}`);
  expect(observations.every((value) => value.passed)).toBe(true);
  return observations;
}

test("Paws response tasks recheck workspace, starter and runner through reconnect and result", async () => {
  const requests = spyOn(globalThis, "fetch");
  try {
    expect(await observationsFor("paws")).toHaveLength(3);
    expect(requests).not.toHaveBeenCalled();
  } finally {
    requests.mockRestore();
  }
}, 30_000);

test("signed response tasks preserve live Linear authority with optional read-only repositories", async () => {
  expect(await observationsFor("linear")).toHaveLength(5);
}, 30_000);

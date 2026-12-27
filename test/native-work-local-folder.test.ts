import { afterEach, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { throwawayEnvironment } from "../scripts/throwaway-environment";
import { runProof } from "./proofs/harness";
import acceptedChange from "./proofs/standalone-accepted-change";
import brokenSettings from "./proofs/standalone-broken-settings";
import dependencies from "./proofs/standalone-dependencies";
import emptyChange from "./proofs/standalone-empty-change";
import localFolder from "./proofs/standalone-local-folder";
import stoppedRun from "./proofs/standalone-stopped-run";

const saved = { ...process.env };
const roots: string[] = [];
afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const scenarios = [
  {
    ...{ name: "standalone-dependencies", proof: dependencies, claims: 10 },
    does: "reevaluates dependencies after an owner decision and restart",
  },
  {
    ...{ name: "standalone-empty-change", proof: emptyChange, claims: 4 },
    does: "asks before completing a code request with no change",
  },
  {
    ...{ name: "standalone-local-folder", proof: localFolder, claims: 8 },
    does: "passes its final checks with GitHub blocked, and the folder stays as it was",
  },
  {
    ...{ name: "standalone-stopped-run", proof: stoppedRun, claims: 5 },
    does: "goes on in a new VM after its agent died halfway",
  },
  {
    ...{ name: "standalone-broken-settings", proof: brokenSettings, claims: 4 },
    does: "waits while the folder's settings are broken",
  },
  {
    ...{ name: "standalone-accepted-change", proof: acceptedChange, claims: 9 },
    does: "is reviewed, goes on from newer commits, and is accepted as a new branch",
  },
];
const skipped = process.platform !== "linux" || process.getuid!() === 0 || process.getgid!() === 0;
test.skipIf(skipped).each(scenarios)(
  "a run on a local folder $does",
  async ({ name, proof, claims }) => {
    const { root, env } = throwawayEnvironment();
    roots.push(root);
    const { PATH: _path, ...rest } = env;
    Object.assign(process.env, rest);
    const result = await runProof(name, proof, root);
    expect(result.assertions.filter((entry) => !entry.passed)).toEqual([]);
    expect(result.assertions.length).toBeGreaterThan(claims);
  },
  240_000,
);

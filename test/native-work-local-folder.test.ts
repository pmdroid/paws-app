import { afterEach, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { throwawayEnvironment } from "../scripts/throwaway-environment";
import { runProof } from "./proofs/harness";
import dependencies from "./proofs/standalone-dependencies";
import emptyChange from "./proofs/standalone-empty-change";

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

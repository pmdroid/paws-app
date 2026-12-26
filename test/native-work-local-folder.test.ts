import { afterEach, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { throwawayEnvironment } from "../scripts/throwaway-environment";
import { runProof } from "./proofs/harness";
import localFolder from "./proofs/standalone-local-folder";

const saved = { ...process.env };
const roots: string[] = [];
afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

test.skipIf(process.platform !== "linux" || process.getuid!() === 0 || process.getgid!() === 0)(
  "a run on a local folder starts and finishes with GitHub blocked, and the folder stays as it was",
  async () => {
    const { root, env } = throwawayEnvironment();
    roots.push(root);
    const { PATH: _path, ...rest } = env;
    Object.assign(process.env, rest);
    const result = await runProof("standalone-local-folder", localFolder, root);
    expect(result.assertions.filter((entry) => !entry.passed)).toEqual([]);
    expect(result.assertions.length).toBeGreaterThan(8);
  },
  240_000,
);

import { afterEach, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { throwawayEnvironment } from "../scripts/throwaway-environment";
import { EXECUTION_TAG_ENV } from "../src/process";
import { runProof } from "./proofs/harness";
import firstAgent from "./proofs/standalone-first-agent";

const saved = { ...process.env };
let root = "";
afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved);
  if (root) rmSync(root, { recursive: true, force: true });
});

test.skipIf(process.platform !== "linux" || process.getuid!() === 0 || process.getgid!() === 0)(
  "an empty Paws gets GitHub and its first agent as plugins and merges the work that waited",
  async () => {
    const throwaway = throwawayEnvironment();
    root = throwaway.root;
    const { PATH: _path, ...env } = throwaway.env;
    Object.assign(process.env, env);
    delete process.env[EXECUTION_TAG_ENV];
    const result = await runProof("standalone-first-agent", firstAgent, root);
    expect(result.assertions.filter((entry) => !entry.passed)).toEqual([]);
    expect(result.assertions.length).toBe(12);
  },
  240_000,
);

import { afterEach, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { throwawayEnvironment } from "../scripts/throwaway-environment";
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
  "work saved in a Paws without an agent is merged by the first agent that its admin installs",
  async () => {
    const throwaway = throwawayEnvironment();
    root = throwaway.root;
    const { PATH: _path, ...env } = throwaway.env;
    Object.assign(process.env, env);
    const result = await runProof("standalone-first-agent", firstAgent, root);
    expect(result.assertions.filter((entry) => !entry.passed)).toEqual([]);
    expect(result.assertions.length).toBe(11);
  },
  240_000,
);

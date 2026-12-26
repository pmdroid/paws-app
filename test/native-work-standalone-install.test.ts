import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { throwawayEnvironment } from "../scripts/throwaway-environment";
import { refuseNetwork } from "./proofs/fixtures/refused-network";
import { runProof } from "./proofs/harness";
import standalone from "./proofs/standalone-install";

const saved = { ...process.env };
const roots: string[] = [];
afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function throwaway() {
  const { root, env } = throwawayEnvironment();
  roots.push(root);
  const { PATH: _path, ...rest } = env;
  Object.assign(process.env, rest);
  return root;
}

test.skipIf(process.platform !== "linux" || process.getuid!() === 0 || process.getgid!() === 0)(
  "a Paws with an empty database and no GitHub or Linear answers, plans and makes a file, each in its own VM",
  async () => {
    const result = await runProof("standalone-install", standalone, throwaway());
    expect(result.assertions.filter((entry) => !entry.passed)).toEqual([]);
    expect(result.assertions.length).toBeGreaterThan(5);
  },
  240_000,
);

test("the standalone proof fails when anything calls GitHub or Linear, also when the caller hides the error", async () => {
  const callers: [string, () => unknown][] = [
    ["https://api.github.com/user", () => fetch("https://api.github.com/user")],
    ["https://github.com/a/b", () => fetch(new Request("https://github.com/a/b"))],
    ["https://api.linear.app/graphql", () => fetch(new URL("https://api.linear.app/graphql"))],
    [
      "git ls-remote https://github.com/a/b",
      () => spawnSync("git", ["ls-remote", "https://github.com/a/b"], { env: process.env }),
    ],
  ];
  for (const [address, call] of callers) {
    const network = refuseNetwork(throwaway());
    const checks: boolean[] = [];
    const expectation = { expect: (_: string, passed: boolean) => void checks.push(passed) };
    try {
      await fetch("https://models.dev/api.json").catch(() => undefined);
      network.expectNoCodeHostOrTracker(expectation);
      await Promise.try(call).catch(() => undefined);
      network.expectNoCodeHostOrTracker(expectation);
      expect(checks).toEqual([true, false]);
      expect(network.refused()).toContain(address);
    } finally {
      network.restore();
    }
  }
});

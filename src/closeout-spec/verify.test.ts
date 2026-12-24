import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { evaluate } from "./evaluate/evaluate";
import type { ResolvedVerify } from "./types";
import { verifyItems, type VerifyStages } from "./verify";

test("a verification receipt requires the same canonical configuration and matching input digests", async () => {
  const root = await mkdtemp(join(tmpdir(), "verify-config-"));
  try {
    let runs = 0;
    let target = "repo";
    const registry: VerifyStages = {
      async resolve() {
        return {
          displayName: "Flow",
          implementationVersion: "1",
          inputDigests: { scenario: "approved", target },
          async run() {
            runs++;
            return { kind: "pass", evidence: [{ id: "screenshot", sha256: "a".repeat(64) }] };
          },
        };
      },
    };
    const check = async (config: ResolvedVerify["config"], execute = true) => {
      const item: ResolvedVerify = {
        id: "browser",
        stageId: "flow",
        kind: "verify",
        gate: "beforePR",
        config,
      };
      const policy = {
        source: "repo" as const,
        entryPath: "policy",
        digest: "same",
        files: [],
        setup: [],
        items: [item],
      };
      const decision = evaluate(policy, [], {
        base: "base",
        head: "head",
        task: "task",
        gate: "beforePR",
        candidate: { session: "s", model: "m", provider: "p" },
      });
      await verifyItems(decision, policy, registry, root, execute);
      return decision.items[0]!;
    };
    expect((await check({ a: 1, b: true })).state).toBe("passed");
    expect((await check({ b: true, a: 1 }, false)).stage?.evidence[0]?.id).toBe("screenshot");
    expect((await check({ b: false, a: 1 }, false)).state).toBe("missing");
    expect((await check({ a: 1, b: false })).state).toBe("passed");
    target = "another";
    expect((await check({ a: 1, b: false })).state).toBe("passed");
    expect(runs).toBe(3);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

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
      await verifyItems(decision, policy, registry, root, execute ? item.id : undefined);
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

test("a check that can't run blocks with its reason, also when its plugin goes away during Closeout", async () => {
  const root = await mkdtemp(join(tmpdir(), "verify-hold-"));
  try {
    const hold = { hold: "browser needs the flow plugin, which isn't installed." };
    let version: string | null = null;
    let leaves = false;
    let runs = 0;
    const registry: VerifyStages = {
      async resolve(_, __, checkId) {
        expect(checkId).toBe("browser");
        if (version === null) return hold;
        return {
          displayName: "Flow",
          implementationVersion: version,
          inputDigests: { scenario: "none" },
          async run() {
            runs++;
            if (leaves) version = null;
            return { kind: "pass", evidence: [] };
          },
        };
      },
    };
    const policy = {
      source: "repo" as const,
      entryPath: "policy",
      digest: "same",
      files: [],
      setup: [],
      items: [
        { id: "browser", stageId: "flow", kind: "verify", gate: "beforePR", config: {} },
      ] satisfies ResolvedVerify[],
    };
    const check = async () => {
      const decision = evaluate(policy, [], {
        base: "base",
        head: "head",
        task: "task",
        gate: "beforePR",
        candidate: { session: "s", model: "m", provider: "p" },
      });
      await verifyItems(decision, policy, registry, root, policy.items[0]!.id);
      return {
        decision: decision.decision,
        state: decision.items[0]!.state,
        message: decision.items[0]!.message,
      };
    };
    const held = {
      decision: "blocked" as const,
      state: "unsupported" as const,
      message: hold.hold,
    };
    expect(await check()).toEqual(held);
    version = "1";
    leaves = true;
    expect(await check()).toEqual(held);
    leaves = false;
    version = "2";
    expect((await check()).state).toBe("passed");
    expect(runs).toBe(2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a result that asks a person stays pending across verification until exactly that is approved", async () => {
  const root = await mkdtemp(join(tmpdir(), "verify-visual-"));
  try {
    let runs = 0;
    let approved = "";
    const ref = { id: "shot", sha256: "a".repeat(64) };
    const registry: VerifyStages = {
      async resolve() {
        return {
          displayName: "Flow",
          implementationVersion: "1",
          inputDigests: { scenario: "approved" },
          async run() {
            runs++;
            return {
              kind: "needs_approval",
              question: "Is that right?",
              show: [{ kind: "image", title: "Shelf", file: ref }],
            };
          },
          async approved(head, digest) {
            return approved === `${head}:${digest}`;
          },
        };
      },
    };
    const policy = {
      source: "repo" as const,
      entryPath: "policy",
      digest: "same",
      files: [],
      setup: [],
      items: [
        { id: "visual", stageId: "flow", kind: "verify", gate: "beforePR", config: {} },
      ] satisfies ResolvedVerify[],
    };
    const check = async (head: string, execute = true) => {
      const decision = evaluate(policy, [], {
        base: "base",
        head,
        task: "task",
        gate: "beforePR",
        candidate: { session: "s", model: "m", provider: "p" },
      });
      await verifyItems(decision, policy, registry, root, execute ? "visual" : undefined);
      return decision.items[0]!;
    };
    const asked = await check("head");
    expect(asked).toMatchObject({
      state: "missing",
      message: "Is that right?",
      stage: { visualReview: true, evidence: [ref] },
    });
    expect(await check("head", false)).toMatchObject({ state: "missing" });
    expect(runs).toBe(1);
    approved = `head:${asked.stage!.approval!.digest}`;
    expect(await check("head", false)).toMatchObject({ state: "passed" });
    expect(await check("new")).toMatchObject({ state: "missing" });
    expect(runs).toBe(2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

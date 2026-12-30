import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CloseoutRunInput, CloseoutVerdict, RulecheckEvaluation } from "../src/closeout";
import { rulecheckPasses } from "../src/closeout-spec";
import { installedRulecheck } from "../src/loop";
import { runChecksStage } from "../src/loop/checks-stage";
import { startInstalledPlugins } from "../src/plugin-packages";
import type { RulecheckAdapter, RulecheckResult } from "../src/plugins";
import { installPackagedPlugin } from "./packaged-plugin";
import { tempStore } from "./pglite";

const base = "a".repeat(40);
const head = "b".repeat(40);
const request = { taskId: "item", worktree: "repo", baseSha: base, headSha: head };
const attempt = {
  itemId: request.taskId,
  base,
  head,
  attemptId: "checks-1",
  rulesDigest: "c".repeat(64),
};
const clean: RulecheckResult = { outcome: "clean", findings: [], version: "0.4.0", stderrTail: "" };
const failed: RulecheckResult = {
  ...clean,
  outcome: "findings",
  findingsOmitted: 2,
  findings: [
    {
      path: "src/a.ts",
      ruleId: "R",
      line: 3,
      column: 1,
      severity: "P2",
      remediation: "Use waitFor.",
    },
  ],
};

test("packaged Rulecheck compares one scan, reuses it across restart and holds enforced work when off or mismatched", async () => {
  const { db, close } = await tempStore();
  const folder = await mkdtemp(join(tmpdir(), "rulecheck-package-"));
  try {
    await installPackagedPlugin(db, "rulecheck");
    const start = async (off = false) =>
      installedRulecheck((await startInstalledPlugins({ store: db, folder, off })).stages);
    let current = await start();
    expect(current).toBeDefined();
    const receipt = {
      ...attempt,
      format: 1 as const,
      reportSha256: "e".repeat(64),
      result: failed,
    };
    const context = { readCheckResults: async () => ({ rulecheck: receipt }) };
    expect(await current!.run(attempt, context)).toMatchObject({
      kind: "send_back",
      findingsOmitted: 2,
      findings: [
        {
          location: "src/a.ts:3:1",
          explanation: "src/a.ts:3:1 [R] Use waitFor.",
          severity: "P2",
          evidence: receipt.reportSha256,
        },
      ],
    });
    for (const stale of [
      { base: head },
      { head: base },
      { attemptId: "other" },
      { itemId: "other" },
      { rulesDigest: "d".repeat(64) },
    ])
      expect((await current!.run({ ...attempt, ...stale }, context)).kind).toBe("blocked");

    let commands = 0;
    let legacy = false;
    let saved: string | undefined;
    let result = clean;
    let required = true;
    let observed: RulecheckEvaluation | undefined;
    const warnings: string[] = [];
    const check = async (rulecheckMode: "shadow" | "enforce" = "enforce") =>
      (
        await runChecksStage(request, {
          remote: true,
          decide: true,
          reportDir: "unused",
          rulecheckMode,
          adapter: {
            required,
            installed: () => current,
            attempt: () => (legacy ? undefined : attempt),
            warn: (reason) => warnings.push(reason),
          },
          async savedReport() {
            return saved;
          },
          async runRulecheck() {
            commands++;
            saved = JSON.stringify({ rulecheck: result });
            return undefined;
          },
          async evaluate(input: CloseoutRunInput): Promise<CloseoutVerdict> {
            observed = input.rulecheck;
            const passes = observed && rulecheckPasses(observed, observed.mode);
            return {
              decision: passes ? "accepted" : "blocked",
              exhausted: false,
              summary: observed?.outcome ?? "missing",
            };
          },
        })
      ).decision;
    expect(await check()).toBe("accepted");
    current = await start();
    expect(await check()).toBe("accepted");
    expect(commands).toBe(1);
    saved = undefined;
    result = failed;
    expect(await check()).toBe("blocked");
    expect(observed!).toMatchObject(failed);
    expect(await check("shadow")).toBe("accepted");
    expect(observed!).toMatchObject(failed);
    expect(warnings).toEqual([]);
    current = await start(true);
    expect(current).toBeUndefined();
    expect(await check()).toBe("blocked");
    expect(await check("shadow")).toBe("accepted");
    expect(observed!).toMatchObject({ outcome: "unjudged" });
    current = await start();
    expect(await check()).toBe("blocked");
    expect(observed!).toMatchObject(failed);
    expect(commands).toBe(2);
    const incompatible: RulecheckAdapter = {
      ...current!,
      async run() {
        return { kind: "pass", evidence: [] };
      },
    };
    current = incompatible;
    expect(await check()).toBe("blocked");
    expect(observed!).toMatchObject({ outcome: "unjudged" });
    required = false;
    expect(await check()).toBe("blocked");
    expect(observed!).toMatchObject(failed);
    expect(warnings).toHaveLength(2);
    expect(commands).toBe(2);
    current = await start();
    required = true;
    result = { ...failed, baselineAllowed: true };
    saved = undefined;
    expect(await check()).toBe("accepted");
    expect(observed!).toMatchObject(result);
    expect(commands).toBe(3);
    legacy = true;
    required = false;
    expect(await check()).toBe("accepted");
    expect(commands).toBe(3);
    required = true;
    expect(await check()).toBe("blocked");
    expect(commands).toBe(4);
  } finally {
    await close();
    await rm(folder, { recursive: true, force: true });
  }
});

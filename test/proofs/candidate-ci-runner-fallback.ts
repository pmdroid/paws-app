import { createCloseoutGate } from "../../src/closeout";
import candidateCi, { checks } from "./candidate-ci-shards";
import type { Proof } from "./harness";

export default {
  ...candidateCi,
  covers: ["src/loop/orchestrator.ts"],
  summary: "When a deferred CI check falls back to the runner, the runner executes it.",
  files: {
    ...candidateCi.files,
    "smoke.test.ts": 'import { test } from "bun:test"; test("smoke", () => {});\n',
  },
  closeoutGate(options) {
    return createCloseoutGate({
      ...options,
      fromCi: options.fromCi?.map((check) =>
        "later" in check ? { id: check.id, later: async () => null } : check,
      ),
    });
  },
  async run(proof) {
    await proof.delegate();
    const settled = await proof.waitFor("the item settles after the runner runs test", async () =>
      ["merged", "failed", "awaiting_input"].includes((await proof.itemState()) ?? ""),
    );
    const fallback = checks[1];
    const report = JSON.parse(fallback?.report ?? "{}");
    const test = report.required?.find((entry: { id: string }) => entry.id === "test");
    proof.expect(
      "The fallback runs test and its result lets the item merge",
      settled &&
        (await proof.itemState()) === "merged" &&
        checks.length === 2 &&
        checks[0]?.fromCi?.includes("test") === true &&
        fallback?.fromCi?.includes("test") === false &&
        test?.result?.exitCode === 0,
      { state: await proof.itemState(), checks },
    );
  },
} satisfies Proof;

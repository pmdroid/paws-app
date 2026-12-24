import { createFakeGitReader } from "../../src/closeout-spec";
import { readMirrorRepositoryConfig } from "../../src/repository-config";
import { stage } from "../stage-fixture";
import fixRound from "./closeout-fix-round";
import type { Proof } from "./harness";
const calls: unknown[] = [];
const yaml = `version: 1
pipeline:
  - use: verify-widgets
    with: {count: 1}
  - use: verify-widgets
    with: {count: 2}
`;
export default {
  covers: ["src/loop/pipeline.ts", "src/repository-config/read.ts", "src/closeout-spec/facade.ts"],
  summary:
    "Trusted main adds ordered verify stages and keeps the original failing command and fix round.",
  config: "[experimental]\nplugin_system = true\n",
  files: { ".agents/paws.yaml": yaml },
  readRepositoryConfig: (path) =>
    readMirrorRepositoryConfig(path, createFakeGitReader({ ".agents/paws.yaml": yaml })),
  policy: fixRound.policy,
  agent: fixRound.agent,
  verifyStages: [
    {
      plugin: stage([], async ({ config }) => {
        calls.push(config);
        return { kind: "pass", evidence: [] };
      }),
    },
  ],
  async run(proof) {
    calls.length = 0;
    await fixRound.run(proof);
    proof.expect(
      "Each candidate runs the extra checks in the declared order",
      Bun.deepEquals(calls, [{ count: 1 }, { count: 2 }, { count: 1 }, { count: 2 }]),
      calls,
    );
  },
} satisfies Proof;

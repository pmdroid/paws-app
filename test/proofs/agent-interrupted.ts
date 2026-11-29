import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { probeRunnerBackend } from "../local/runner-backend";
import type { Proof } from "./harness";

export default {
  covers: ["src/runner-backend/**", "src/runner-worker/**", "src/runner-protocol/results.ts"],
  summary:
    "An unsolicited interrupted runner turn restarts once only after its stop checkpoint is published.",
  agent: () => [],
  async run(proof) {
    const root = mkdtempSync(join(tmpdir(), "paws-interrupted-proof-"));
    try {
      const observed: string[] = [];
      await probeRunnerBackend(
        root,
        (name, passed, value) => {
          observed.push(name);
          proof.expect(name, passed, value);
        },
        { interruptionOnly: true },
      );
      proof.expect(
        "the interrupted turn and its refused stop checkpoint were both checked",
        observed.includes("an unsolicited interruption saves WIP and restarts only once") &&
          observed.includes(
            "a refused, failed or missing stop checkpoint prevents interruption retry",
          ),
        observed,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
} satisfies Proof;

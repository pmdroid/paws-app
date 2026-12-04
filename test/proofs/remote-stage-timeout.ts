import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { probeRunnerBackend } from "../local/runner-backend";
import type { Proof } from "./harness";

export default {
  covers: ["src/db/items.ts", "src/runner-backend/failover.ts"],
  summary:
    "Remote fix timeouts use the recovery budget until counted time reaches a configured cap.",
  agent: () => [],
  async run(proof) {
    const root = mkdtempSync(join(tmpdir(), "paws-stage-timeout-"));
    try {
      await probeRunnerBackend(root, proof.expect, { timeoutOnly: true });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
} satisfies Proof;

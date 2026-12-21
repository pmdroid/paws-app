import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CHILD_TIMEOUT_MS = 150_000;

// Startup spies belong to a separate process, away from parallel test files.
test.skipIf(process.platform !== "linux" || process.getuid!() === 0 || process.getgid!() === 0)(
  "Paws with no Linear settings takes work with no issue to a pull request on the starter's runner",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "paws-no-linear-e2e-"));
    try {
      const child = Bun.spawn(
        [process.execPath, "--no-env-file", "test/fixtures/runner-no-linear-pull-request.ts", root],
        {
          env: {
            PATH: process.env.PATH,
            HOME: root,
            DBUS_SESSION_BUS_ADDRESS: "unix:path=/nonexistent",
          },
          stdout: "pipe",
          stderr: "pipe",
          timeout: CHILD_TIMEOUT_MS,
        },
      );
      const [exit, output, errors] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      expect(exit, output + errors).toBe(0);
      expect(output).toContain("no-linear pull request passed");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  CHILD_TIMEOUT_MS + 10_000,
);

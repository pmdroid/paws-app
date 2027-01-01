import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CHILD_TIMEOUT_MS = 120_000;

// Why: Each test starts a whole Paws and runner. Side by side they starve each other on a busy CI machine.
test.skipIf(process.platform !== "linux" || process.getuid!() === 0 || process.getgid!() === 0)(
  "Paws.stop preserves a real runner mid-implementation and mid-review",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "paws-restart-e2e-"));
    try {
      const child = Bun.spawn(
        [process.execPath, "--no-env-file", "test/fixtures/runner-paws-restart.ts", root],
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
      expect(output).toContain("restart integration passed");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  CHILD_TIMEOUT_MS + 10_000,
);

for (const [stop, phase] of [
  ["crash", "running"],
  ["graceful", "preparing"],
] as const) {
  test.skipIf(process.platform !== "linux" || process.getuid!() === 0 || process.getgid!() === 0)(
    `runner ${stop} during ${phase} recovers from its branch through the real runtime`,
    async () => {
      const root = mkdtempSync(join(tmpdir(), "paws-runner-restart-e2e-"));
      try {
        const child = Bun.spawn(
          [
            process.execPath,
            "--no-env-file",
            "test/fixtures/runner-paws-restart.ts",
            root,
            stop,
            phase,
          ],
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
        expect(output).toContain("runner restart integration passed");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
    CHILD_TIMEOUT_MS + 10_000,
  );
}

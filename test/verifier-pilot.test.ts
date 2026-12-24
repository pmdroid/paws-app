import { expect, test } from "bun:test";
import { classify, runPilot } from "../scripts/verifier-pilot/report";
import { launcher, scenarios } from "../scripts/verifier-pilot/synthetic";

test("only a reached old failure and a new pass can prove a change", () => {
  expect(classify("fail", "pass", "fail")).toBe("proven");
  expect(classify("pass", "pass", "fail")).toBe("already_passed");
  expect(classify("pass", "pass", "fail", true)).toBe("preserved");
  expect(classify("pass", "fail", "fail")).toBe("regression");
  expect(classify("fail", "fail", "fail")).toBe("both_failed");
  expect(classify("fail", "pass", "pass")).toBe("discarded");
  expect(classify("unknown", "pass", "fail")).toBe("unknown");
  expect(classify("fail", "pass", "timeout")).toBe("unknown");
  expect(classify("fail", "missing", "fail")).toBe("missing");
});

test("synthetic black-box checks record the same probe on fresh listeners, including timeout and cleanup", async () => {
  const report = await runPilot(scenarios, (target) => {
    const candidate = launcher(target);
    return {
      port: candidate.port,
      async close() {
        await candidate.close();
        // Why: Rebinding proves the old listener released its port, including after a timeout.
        const rebound = Bun.serve({
          hostname: "127.0.0.1",
          port: candidate.port,
          reusePort: false,
          fetch: () => new Response(null),
        });
        await rebound.stop(true);
      },
    };
  });
  expect(report.entries.map((entry) => entry.outcome)).toEqual([
    "proven",
    "regression",
    "preserved",
    "already_passed",
    "both_failed",
    "discarded",
    "unknown",
    "missing",
  ]);
  const runs = report.entries.flatMap((entry) => entry.runs);
  expect(runs).toHaveLength(21);
  for (const entry of report.entries) {
    for (const run of entry.runs) {
      expect(entry.probeHash).toBe(run.probeHash);
      expect(run.cleanedUp).toBe(true);
    }
  }
  expect(runs.some((run) => run.result === "timeout" && run.exitCode === null)).toBe(true);
  expect(runs[1]).toMatchObject({
    target: "new",
    result: "pass",
    exitCode: 0,
    response: { status: 200, body: "ready" },
  });
  expect(runs[2]).toMatchObject({
    target: "empty",
    result: "fail",
    exitCode: 1,
    response: { status: 200, body: "" },
  });
  expect(report.scenariosHash).toMatch(/^[0-9a-f]{64}$/);
  expect(report.launcherHash).toMatch(/^[0-9a-f]{64}$/);
});

test("a launcher failure or exhausted command budget never looks like old behavior", async () => {
  const failed = await runPilot(scenarios.slice(0, 1), () => {
    throw new Error("cannot bind");
  });
  expect(failed.entries[0]?.outcome).toBe("unknown");
  const stopped = await runPilot(
    scenarios,
    () => {
      throw new Error("must not start");
    },
    AbortSignal.abort(),
  );
  expect(stopped.timedOut).toBe(true);
  expect(
    stopped.entries.every((entry) => entry.outcome === "missing" && entry.runs.length === 0),
  ).toBe(true);
});

test("the command rejects external checks before opening listeners", async () => {
  const command = Bun.spawn(
    [process.execPath, "--no-env-file", "scripts/verify-pilot.ts", "external.ts"],
    { env: {}, stdout: "pipe", stderr: "pipe" },
  );
  expect(await command.exited).not.toBe(0);
  expect(await new Response(command.stderr).text()).toContain(
    "only the built-in synthetic scenarios",
  );
  expect(await new Response(command.stdout).text()).toBe("");
});

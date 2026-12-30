import { chownSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readRunnerJob, readRunnerResultFile, type RunnerJob } from "../../src/runner-execution";

process.umask(0o077);
const root = mkdtempSync(join(tmpdir(), "paws-short-native-reads-"));
if (process.getuid!() === 0) {
  chownSync(root, 1001, 1001);
  process.setgroups!([]);
  process.setgid!(1001);
  process.setuid!(1001);
}
const runnerUid = process.getuid!();
const id = "01K00000000000000000000000";
const job: RunnerJob = {
  executionId: id,
  command: {
    id: "command",
    runnerId: "runner",
    workspaceId: "workspace",
    issuedAt: 1,
    expiresAt: 2,
    type: "probe",
    profile: { agent: "codex", model: null },
  },
};
const spool = { root: join(root, "spool"), runnerUid };
mkdirSync(join(spool.root, id), { recursive: true });
writeFileSync(join(spool.root, id, "job.json"), JSON.stringify(job).padEnd(65_539));
const results = { root: join(root, "results"), runnerUid };
const payload = "actual-native-short-read".padEnd(65_539, "x");
mkdirSync(join(results.root, id), { recursive: true });
for (const name of ["result.json", "events.jsonl"])
  writeFileSync(join(results.root, id, name), payload);
const metrics = (
  globalThis as unknown as {
    shortReadMetrics: { reset(): void; snapshot(): { allocatedBytes: number; reads: number } };
  }
).shortReadMetrics;
const observations: Record<string, unknown> = { root };
metrics.reset();
if (JSON.stringify(readRunnerJob(spool, id)) !== JSON.stringify(job))
  throw new Error("Short reads changed job content");
observations.job = metrics.snapshot();
for (const name of ["result.json", "events.jsonl"] as const) {
  metrics.reset();
  if (readRunnerResultFile(results, id, name).toString() !== payload)
    throw new Error("Short reads changed result content");
  observations[name] = metrics.snapshot();
}
console.log(JSON.stringify(observations));

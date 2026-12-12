import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  probeRunnerTranscriptAdapters,
  probeRunnerTranscriptStartup,
  probeRunnerTranscriptStorage,
} from "./local/runner-transcript-config";

async function observe(probe: typeof probeRunnerTranscriptStorage, expected: number) {
  const root = mkdtempSync(join(tmpdir(), "paws-transcript-config-test-"));
  const observations: string[] = [];
  try {
    await probe(root, (name, passed) => {
      expect(passed).toBe(true);
      observations.push(name);
    });
    expect(observations).toHaveLength(expected);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("protected transcript configuration feeds explicit storage", async () => {
  await observe(probeRunnerTranscriptStorage, 4);
}, 60_000);

test("startup without a runner answers health and remote prerequisites fail first", async () => {
  await observe(probeRunnerTranscriptStartup, 1);
}, 60_000);

test("configured transcript adapters preserve transcripts in S3 and on local disk", async () => {
  await observe(probeRunnerTranscriptAdapters, 4);
}, 60_000);

test("transcript configuration stdin failures retain fixed guidance without credential contents", async () => {
  const secret = "StdinOnlyS3Credential";
  const child = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      "-e",
      `
    import { runRunnerTranscriptStorageCli } from "./src/runner-transcript-config";
    Object.defineProperty(process, "stdin", { value: { async *[Symbol.asyncIterator]() { throw new Error("${secret}"); } } });
    process.exitCode = await runRunnerTranscriptStorageCli(["configure"], "/unused");
  `,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [exit, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  expect(exit).toBe(1);
  expect(stderr.trim().split("\n")).toHaveLength(1);
  expect(stderr).toContain("Runner transcript storage configuration is missing or invalid.");
  expect(stderr).not.toContain(secret);
});

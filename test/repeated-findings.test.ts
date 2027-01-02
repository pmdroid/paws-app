import { afterEach, expect, test } from "bun:test";
import { scratchDirectory } from "./local/scratch";
import { tempStore } from "./pglite";
import { evidencePath } from "../src/closeout";
import type { Finding } from "../src/closeout-spec";
import { createEvidenceStore } from "../src/closeout-spec/evidence/store";
import { PAWS_CLOSEOUT_NAME, PAWS_CLOSEOUT_VERSION } from "../src/closeout-spec/evaluate";
import { insertQueuedItem } from "../src/db";
import { implementPrompt } from "../src/loop/agents";
import { createDbCloseoutProgress } from "../src/loop/closeout-progress";
import { repeatedFindings } from "../src/loop/repeated-findings";

const INSTRUCTION =
  "Patching the reported line has not worked for these files. Find the design flaw they share and change that mechanism, or call propose_split if the fix doesn't fit this pull request.";
const TITLE = "Files that failed review more than once";
const open: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of open.splice(0)) await close();
});

const at = (location: string, severity: Finding["severity"] = "P1", explanation = location) => ({
  severity,
  location,
  explanation,
  evidence: "observed",
});

async function history(
  rounds: readonly { findings: Finding[]; preExisting?: number[]; decision?: string }[],
) {
  const { db, close } = await tempStore();
  open.push(close);
  const home = scratchDirectory("paws-repeated-");
  await insertQueuedItem(db, { id: "acme-1", now: 1, sessionKey: "acme-session" });
  const producer = { name: PAWS_CLOSEOUT_NAME, version: PAWS_CLOSEOUT_VERSION };
  for (const [index, { findings, preExisting = [], decision = "rejected" }] of rounds.entries()) {
    const now = (index + 1) * 1000;
    const progress = createDbCloseoutProgress(db, "acme-1", () => now);
    const identity = {
      taskId: "ACME-1",
      base: "b".repeat(40),
      head: String(index + 1).repeat(40),
      policyDigest: `sha256:${"ab".repeat(32)}`,
      policyPath: null,
    };
    await createEvidenceStore({ root: evidencePath("ACME-1", home) }).add({
      specVersion: "0.1",
      recordType: "review",
      itemId: "review",
      task: "ACME-1",
      base: identity.base,
      head: identity.head,
      policyDigest: identity.policyDigest,
      attempt: 1,
      evaluator: producer,
      producer: { session: "review", model: "codex", provider: "openai" },
      findings,
      artifacts: [],
    });
    await progress.begin(identity);
    await progress.step(identity, {
      id: "review",
      cause: "result",
      kind: "review",
      state: "failed",
      command: "review",
      detail: null,
      attempt: 1,
      timeoutSeconds: null,
      startedAt: now,
      finishedAt: now,
      exitCode: null,
      timedOut: false,
      timeoutReason: null,
      truncated: false,
      logPath: null,
      evidencePath: null,
      findings: null,
      ordinal: 0,
      failOn: "P1",
      preExisting,
    });
    await progress.finish(identity, decision);
  }
  const files = await repeatedFindings(db, "acme-1", "ACME-1", home);
  return {
    files,
    prompt: implementPrompt({ identifier: "ACME-1", title: "Rocket", repeatedFindings: files }),
  };
}

test("the round 3 fix prompt lists a file that failed rounds 1 and 2, newest first", async () => {
  const { prompt } = await history([
    { findings: [at("src/rocket.ts:12"), at("src/once.ts:3")] },
    { findings: [at("src/rocket.ts:40:2", "P0")] },
  ]);
  expect(prompt).toContain(
    [
      `## ${TITLE}`,
      "src/rocket.ts:",
      "- P0 at src/rocket.ts:40:2: src/rocket.ts:40:2",
      "- P1 at src/rocket.ts:12: src/rocket.ts:12",
      INSTRUCTION,
    ].join("\n"),
  );
  expect(prompt).not.toContain("src/once.ts");
});

test("the first fix round has no section, even with two findings in one file", async () => {
  const { prompt } = await history([{ findings: [at("src/rocket.ts:1"), at("src/rocket.ts:2")] }]);
  expect(prompt).not.toContain(TITLE);
});

test("findings below failOn and in code from before the change don't count", async () => {
  const { files } = await history([
    { findings: [at("src/low.ts:1", "P2"), at("src/old.ts:1")], preExisting: [1] },
    { findings: [at("src/low.ts:1"), at("src/old.ts:1")] },
  ]);
  expect(files).toEqual([]);
});

test("the section ends once Closeout accepted the work", async () => {
  const findings = [at("src/rocket.ts:1")];
  const { files } = await history([
    { findings },
    { findings },
    { findings: [], decision: "accepted" },
  ]);
  expect(files).toEqual([]);
});

test("the lists stop at 5 files, 10 findings per file and 400 characters", async () => {
  const findings = Array.from({ length: 6 }, (_, file) =>
    Array.from({ length: 6 }, (_line, line) =>
      at(`src/${file}.ts:${line + 1}`, "P1", "x".repeat(500)),
    ),
  ).flat();
  const { files } = await history([{ findings }, { findings }]);
  expect(files.map((file) => file.findings.length)).toEqual([10, 10, 10, 10, 10]);
  expect(files[0]!.findings[0]!.explanation).toBe("x".repeat(400));
});

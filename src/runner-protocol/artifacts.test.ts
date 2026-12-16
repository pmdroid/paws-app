import { expect, test } from "bun:test";
import { RunnerArtifactSchema } from "./artifacts";

const artifact = {
  id: "0b6f3c39-6a0e-4a4e-9d4e-3f1f3e2a7c11",
  path: "docs/report.md",
  displayName: "report.md",
  mimeType: "text/markdown",
  sizeBytes: 12,
  sha256: "a".repeat(64),
  attachToIssue: false,
};
const evidence = { checkId: "visual-proof", attempt: 1, headCommit: "b".repeat(40) };

test("an artifact may mark itself for the pull request and its evidence as a baseline", () => {
  expect(RunnerArtifactSchema.parse({ ...artifact, pullRequest: true }).pullRequest).toBe(true);
  const screenshot = {
    ...artifact,
    path: "shot.png",
    displayName: "shot.png",
    mimeType: "image/png",
    evidence: { ...evidence, baseline: true },
  };
  expect(RunnerArtifactSchema.parse(screenshot).evidence?.baseline).toBe(true);
  const older = RunnerArtifactSchema.parse({ ...screenshot, evidence });
  expect(older.pullRequest).toBeUndefined();
  expect(older.evidence?.baseline).toBeUndefined();
});

test("an unknown artifact or evidence field is not taken", () => {
  expect(RunnerArtifactSchema.parse({ ...artifact, unknownField: true })).toEqual(artifact);
  expect(
    RunnerArtifactSchema.parse({ ...artifact, evidence: { ...evidence, unknownField: true } })
      .evidence,
  ).toEqual(evidence);
  expect(RunnerArtifactSchema.safeParse({ ...artifact, pullRequest: "yes" }).success).toBe(false);
});

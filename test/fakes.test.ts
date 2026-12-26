import { describe, expect, test } from "bun:test";
import { createFakeCloseoutGate } from "../src/closeout";
import { createFakeGitHub } from "../packages/plugin-github/src/github";

describe("fakes", () => {
  test("closeout and github record calls", async () => {
    const gate = createFakeCloseoutGate("rejected");
    const verdict = await gate.run({
      taskId: "ENG-1",
      worktree: "/tmp/wt",
      baseSha: "a",
      headSha: "b",
    });
    expect(verdict.decision).toBe("rejected");
    expect(gate.runs).toHaveLength(1);

    const github = createFakeGitHub();
    const token = await github.mintInstallationToken({
      installationId: "99",
      repository: "pmdroid/paws-demo",
    });
    expect(token.token).toBe("fake-installation-token");
    const pr = await github.open({
      repository: "pmdroid/paws-demo",
      head: "paws/eng-1",
      base: "main",
      title: "Export",
      body: "Fixes ENG-1",
    });
    const merged = await github.merge({
      repository: "pmdroid/paws-demo",
      number: pr.number,
      expectedHeadSha: "abc",
    });
    expect(merged.merged).toBe(true);
    expect(github.opened).toHaveLength(1);
  });
});

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, expect, test } from "bun:test";
import { createCloseoutSession, workspacePolicyFiles } from "../src/closeout-spec";
import { loggedSessionCloseout } from "../src/closeout";
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function temp(): string {
  const root = mkdtempSync(join(tmpdir(), "skipped-check-"));
  roots.push(root);
  return root;
}
function writeTestPolicy(repo: string, exec: readonly string[] = ["true"]): void {
  writeFileSync(
    join(repo, ".agents", "closeout.yaml"),
    [
      'specVersion: "0.1"',
      "items:",
      "  - id: test",
      "    kind: command",
      "    gate: beforePR",
      `    exec: ${JSON.stringify(exec)}`,
      "    timeoutSeconds: 30",
      "",
    ].join("\n"),
  );
}

function initRepo(root: string): void {
  mkdirSync(join(root, ".agents"), { recursive: true });
  const git = (...args: string[]) => {
    const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
    if (result.status !== 0) throw new Error(result.stderr);
  };
  git("init", "-b", "main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  writeFileSync(join(root, "README.md"), "hello\n");
  git("add", "README.md");
  git("commit", "-m", "init");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
}

for (const refused of [false, true]) {
  test(`accountless checks completes skipped commands, refused=${refused}`, async () => {
    const root = temp();
    const repo = join(root, "repo");
    initRepo(repo);
    writeTestPolicy(repo);
    const policy = join(repo, ".agents", "closeout.yaml");
    writeFileSync(
      policy,
      readFileSync(policy, "utf8") +
        `
  - id: skipped
    kind: command
    gate: beforePR
    exec: ["${refused ? "curl" : "true"}"]
    timeoutSeconds: 30
`,
    );
    const session = createCloseoutSession(repo, {
      policy: async () => workspacePolicyFiles(repo),
      allowCommand(argv) {
        if (refused && argv[0] === "curl") throw new Error("Command refused");
      },
    });
    await session.run("test");
    const report = JSON.parse(await session.runRemaining("shadow"));
    expect(
      report.required.find((check: { id: string }) => check.id === "test").result.exitCode,
    ).toBe(0);
    const skipped = report.required.find((check: { id: string }) => check.id === "skipped");
    if (refused) {
      expect(skipped.result).toBeUndefined();
      expect(() =>
        loggedSessionCloseout(JSON.stringify(report), {
          itemId: "skipped",
          argv: ["curl"],
          expectedHead: report.head,
          timeoutSeconds: 30,
          logFile: join(root, "log"),
          artifactPath: "log",
          cwd: repo,
        }),
      ).toThrow("no result for skipped (it never started)");
    } else {
      expect(skipped.result.exitCode).toBe(0);
      expect(report.pending).toEqual([]);
    }
  });
}

test("the Closeout session runs a later command after an earlier one failed", async () => {
  const root = temp();
  const repo = join(root, "repo");
  initRepo(repo);
  writeFileSync(
    join(repo, ".agents", "closeout.yaml"),
    `specVersion: "0.1"
items:
  - { id: lint, kind: command, gate: beforePR, exec: ["false"], timeoutSeconds: 5 }
  - { id: test, kind: command, gate: beforePR, exec: ["true"], timeoutSeconds: 30 }
`,
  );
  const session = createCloseoutSession(repo, { policy: async () => workspacePolicyFiles(repo) });
  const report = JSON.parse(await session.runRemaining("shadow"));
  const result = (id: string) =>
    report.required.find((check: { id: string }) => check.id === id).result;
  expect(result("lint").exitCode).toBe(1);
  expect(result("test").exitCode).toBe(0);
});

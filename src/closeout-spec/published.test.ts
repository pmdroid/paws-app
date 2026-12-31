import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { publishedAtHead } from "./published";
import { scrubCommandEnv } from "./run/env";
import type { PublishedEvidence } from "./types";

const ITEMS = [{ id: "visual-proof", paths: ["web/"] }];
const PAGE = Array.from({ length: 30 }, (_, n) => `line ${n + 1}`);

let repo: string;

function git(...args: string[]): string {
  const result = Bun.spawnSync(
    ["git", "-c", "user.name=Paws Test", "-c", "user.email=paws-test@example.invalid", ...args],
    { cwd: repo, env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" } },
  );
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
  return result.stdout.toString().trim();
}

function write(file: string, lines: readonly string[]): void {
  mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
  writeFileSync(path.join(repo, file), `${lines.join("\n")}\n`);
}

function commit(message: string): string {
  git("add", "-A");
  git("commit", "-q", "--no-gpg-sign", "-m", message);
  return git("rev-parse", "HEAD");
}

function edit(lines: readonly string[], at: number, text: string): string[] {
  return lines.map((line, index) => (index === at ? text : line));
}

function taskApproved(): { approved: string } {
  git("init", "-q", "-b", "main");
  write("web/page.tsx", PAGE);
  write("server.ts", ["serve()"]);
  commit("init");
  git("checkout", "-q", "-b", "task");
  write("web/page.tsx", edit(PAGE, 2, "task line 3"));
  return { approved: commit("task: change the page") };
}

function mainMovesAndTaskRebases(): { head: string; base: string } {
  git("checkout", "-q", "main");
  write("web/page.tsx", edit(PAGE, 24, "main line 25"));
  write("web/other.tsx", ["export const other = 1;"]);
  write("server.ts", ["serve({ port: 8787 })"]);
  commit("main: unrelated change");
  git("checkout", "-q", "task");
  git("rebase", "-q", "main");
  return { head: git("rev-parse", "HEAD"), base: git("merge-base", "HEAD", "main") };
}

beforeEach(() => {
  repo = mkdtempSync(path.join(tmpdir(), "paws-published-"));
});

afterEach(() => {
  rmSync(repo, { recursive: true, force: true });
});

describe("published files across a rebase", () => {
  test("the published screenshots stay when only main's changes come in", async () => {
    const { approved } = taskApproved();
    const { head, base } = mainMovesAndTaskRebases();
    const published: PublishedEvidence[] = [
      { id: "ev-1", checkId: "visual-proof", media: "image", commit: approved },
    ];
    expect(
      await publishedAtHead(repo, head, published, ITEMS, scrubCommandEnv(), base),
    ).toHaveLength(1);
  });

  test("files that another check shows count only at the commit they were published at", async () => {
    const { approved } = taskApproved();
    const { head, base } = mainMovesAndTaskRebases();
    const items = [{ ...ITEMS[0]!, thisCommit: true as const }, { id: "logs" }];
    const entry = (id: string, checkId: string, at: string): PublishedEvidence => ({
      id,
      checkId,
      media: "image",
      commit: at,
    });
    const kept = await publishedAtHead(
      repo,
      head,
      [entry("old", "visual-proof", approved), entry("new", "visual-proof", head)],
      items,
      scrubCommandEnv(),
      base,
    );
    expect(kept.map(({ id }) => id)).toEqual(["new"]);
  });
});

test("shallow ancestry uses compare status with the current head as the compare base", async () => {
  const { approved } = taskApproved();
  write("web/page.tsx", edit(PAGE, 2, "later change"));
  const head = commit("later");
  const shallow = path.join(repo, "shallow.git");
  git("init", "--bare", "-q", shallow);
  git("--git-dir", shallow, "fetch", "-q", "--depth=1", `file://${repo}`, approved, head);
  const entries: PublishedEvidence[] = [
    { id: "ev-1", checkId: "visual-proof", media: "image", commit: approved },
  ];
  for (const status of ["behind", "identical", "ahead", "diverged", "error"]) {
    const result = await publishedAtHead(
      shallow,
      head,
      entries,
      ITEMS,
      scrubCommandEnv(),
      undefined,
      async (directory, base, compared) => {
        expect([directory, base, compared]).toEqual([shallow, head, approved]);
        return status === "error" ? { ok: false, stderr: "unavailable" } : { ok: true, status };
      },
    );
    expect(result).toEqual(status === "behind" || status === "identical" ? entries : []);
  }
});

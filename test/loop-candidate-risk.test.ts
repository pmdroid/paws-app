import { describe, expect, test } from "bun:test";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { highRiskPathsFileAt } from "../src/loop";
import { classifyPathsRisk } from "../src/loop/candidate-risk";
import { tempHome } from "./helpers";

function repo() {
  const dir = tempHome();
  const run = (...args: string[]) => {
    const result = Bun.spawnSync(["git", "-C", dir, ...args], {
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString();
  };
  run("init", "-q", "-b", "main");
  run("config", "user.email", "paws-test@example.com");
  run("config", "user.name", "Paws Test");
  run("config", "commit.gpgsign", "false");
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  const commit = () => {
    run("add", "-A");
    run("commit", "-q", "--allow-empty", "-m", "change");
    return run("rev-parse", "HEAD").trim();
  };
  const git = async (args: string[]) => run(...args);
  return { dir, write, commit, git };
}

async function classify(input: {
  git: (args: string[]) => Promise<string>;
  base: string;
  head: string;
  settingsGlobs: readonly string[];
}) {
  const changed = await input.git(["diff", "--name-only", "--no-renames", input.base, input.head]);
  return classifyPathsRisk({ ...input, changed: changed.split("\n").filter(Boolean) });
}

describe("classifyPathsRisk", () => {
  test("a candidate that changes no high-risk path is normal", async () => {
    const { write, commit, git } = repo();
    write("src/auth/session.ts", "a\n");
    const base = commit();
    write("docs/readme.md", "b\n");
    const head = commit();
    expect(
      await classify({ git, base, head, settingsGlobs: ["src/auth/**"] }),
    ).toEqual({ tier: "normal", paths: [], matches: [] });
  });

  test("settings globs and the base commit's file both add high-risk paths", async () => {
    const { write, commit, git } = repo();
    write(".paws/high-risk-paths", "# reviewed by a person\ninfra/**\n");
    const base = commit();
    write("src/auth/session.ts", "a\n");
    write("infra/main.tf", "b\n");
    write("src/loop/brief.ts", "c\n");
    const head = commit();
    expect(
      await classify({ git, base, head, settingsGlobs: ["src/auth/**"] }),
    ).toEqual({
      tier: "high",
      paths: ["infra/main.tf", "src/auth/session.ts"],
      matches: [
        { path: "infra/main.tf", lists: ["file"] },
        { path: "src/auth/session.ts", lists: ["settings"] },
      ],
    });
  });

  test("a candidate cannot remove its own paths from the file", async () => {
    const { dir, write, commit, git } = repo();
    write(".paws/high-risk-paths", "infra/**\n");
    const base = commit();
    rmSync(join(dir, ".paws/high-risk-paths"));
    write("infra/main.tf", "b\n");
    const head = commit();
    expect(await classify({ git, base, head, settingsGlobs: [] })).toEqual({
      tier: "high",
      paths: [".paws/high-risk-paths", "infra/main.tf"],
      matches: [
        { path: ".paws/high-risk-paths", lists: ["built-in"] },
        { path: "infra/main.tf", lists: ["file"] },
      ],
    });
  });

  test("a path added by the candidate's own file does not count", async () => {
    const { write, commit, git } = repo();
    const base = commit();
    write(".paws/high-risk-paths", "docs/**\n");
    write("docs/a.md", "a\n");
    const head = commit();
    expect((await classify({ git, base, head, settingsGlobs: [] })).paths).toEqual([
      ".paws/high-risk-paths",
    ]);
  });

  test("a path both lists match names both", async () => {
    const { write, commit, git } = repo();
    write(".paws/high-risk-paths", "src/auth/**\n");
    const base = commit();
    write("src/auth/session.ts", "a\n");
    const head = commit();
    expect(
      (await classify({ git, base, head, settingsGlobs: ["src/**/*.ts"] })).matches,
    ).toEqual([{ path: "src/auth/session.ts", lists: ["settings", "file"] }]);
  });

  test("moving a file out of a high-risk directory is high", async () => {
    const { dir, write, commit, git } = repo();
    write("src/auth/session.ts", "export const session = 1;\n");
    const base = commit();
    mkdirSync(join(dir, "src/other"), { recursive: true });
    renameSync(join(dir, "src/auth/session.ts"), join(dir, "src/other/session.ts"));
    const head = commit();
    expect(
      (await classify({ git, base, head, settingsGlobs: ["src/auth/**"] })).paths,
    ).toEqual(["src/auth/session.ts"]);
  });

  test("the repository file is read at a commit, and a commit without one has none", async () => {
    const { write, commit, git } = repo();
    const without = commit();
    write(".paws/high-risk-paths", "# owners review these\nsrc/auth/**\n\n!docs/**\n");
    const withFile = commit();
    expect(await highRiskPathsFileAt(git, without)).toBeNull();
    expect(await highRiskPathsFileAt(git, withFile)).toEqual(["src/auth/**"]);
  });
});

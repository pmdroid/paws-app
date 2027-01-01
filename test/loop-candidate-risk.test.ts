import { describe, expect, test } from "bun:test";
import { mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { RuleFileGlob } from "../src/core";
import { classifyPathsRisk, personFilesSteps } from "../src/loop/candidate-risk";
import { parseRepositoryConfig, resolveRepositoryMergeSettings } from "../src/repository-config";
import { tempHome } from "./helpers";
import { tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";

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

const CONFIG = ".agents/paws.yaml";
const EVERY: readonly RuleFileGlob[] = [".agents/**", ".paws/**", ".rulecheck/**"];
const yaml = (merge = "") => `version: 1\n${merge}`;
const choice = (list: string) => yaml(`merge:\n  rule_files:\n    ${list}\n`);

async function classify(input: {
  git: (args: string[]) => Promise<string>;
  base: string;
  head: string;
  person?: readonly string[];
}) {
  const changed = await input.git(["diff", "--name-only", "--no-renames", input.base, input.head]);
  return classifyPathsRisk({
    ...input,
    person: input.person ?? EVERY,
    changed: changed.split("\n").filter(Boolean),
  });
}

/* Why: One change from `before` to `after`; a null file is removed. */
async function change(
  before: Record<string, string>,
  after: Record<string, string | null>,
  person?: readonly string[],
) {
  const { dir, write, commit, git } = repo();
  for (const [path, text] of Object.entries(before)) write(path, text);
  const base = commit();
  for (const [path, text] of Object.entries(after))
    if (text === null) rmSync(join(dir, path));
    else write(path, text);
  return classify({ git, base, head: commit(), ...(person ? { person } : {}) });
}

describe("classifyPathsRisk", () => {
  test("files outside Paws' rule folders never ask", async () => {
    expect(await change({ "src/auth/a.ts": "a\n" }, { "src/auth/a.ts": "b\n" })).toEqual({
      tier: "normal",
      paths: [],
      matches: [],
    });
  });

  test("without a choice each rule folder asks", async () => {
    for (const path of [".agents/skills/x/SKILL.md", ".paws/notes", ".rulecheck/rules/a.rule.ts"])
      expect(await change({}, { [path]: "a\n", "src/x.ts": "x\n" })).toEqual({
        tier: "high",
        paths: [path],
        matches: [{ path, lists: ["built-in"] }],
      });
  });

  test("a folder that main leaves to the checks doesn't ask, the others still do", async () => {
    const main = { [CONFIG]: choice('".rulecheck/**": checks') };
    const person = [".agents/**", ".paws/**"] as const;
    expect((await change(main, { ".rulecheck/a.rule.ts": "a\n" }, person)).tier).toBe("normal");
    expect(
      (await change(main, { ".rulecheck/a.rule.ts": "a\n", ".agents/a.md": "a\n" }, person)).paths,
    ).toEqual([".agents/a.md"]);
  });

  test("a change that adds the choice asks", async () => {
    expect(
      (await change({ [CONFIG]: yaml() }, { [CONFIG]: choice('".agents/**": checks') })).matches,
    ).toEqual([{ path: CONFIG, lists: ["built-in", "rule-files"] }]);
    expect((await change({}, { [CONFIG]: choice('".agents/**": checks') })).paths).toEqual([
      CONFIG,
    ]);
  });

  const open = { [CONFIG]: choice('".agents/**": checks') };
  const person = [".paws/**", ".rulecheck/**"] as const;
  test.each([
    ["widens it", choice('".agents/**": checks\n    ".rulecheck/**": checks')],
    ["takes it back", choice('".agents/**": person')],
    ["removes it", yaml()],
    ["removes the file", null],
    ["breaks the file", "version: 1\nmerge: [\n"],
    ["names an unknown value", choice('".agents/**": nobody')],
  ])("a change that %s asks although main leaves .agents to the checks", async (_, text) => {
    expect((await change(open, { [CONFIG]: text }, person)).matches).toEqual([
      { path: CONFIG, lists: ["rule-files"] },
    ]);
  });

  test("a change elsewhere in the file doesn't ask when main leaves .agents to the checks", async () => {
    const other = `${choice('".agents/**": checks')}  review_apps: ["review-bot"]\n`;
    expect((await change(open, { [CONFIG]: other }, person)).tier).toBe("normal");
  });

  test("a config that becomes a link asks", async () => {
    const { dir, write, commit, git } = repo();
    write(CONFIG, open[CONFIG]!);
    write("other.yaml", open[CONFIG]!);
    const base = commit();
    rmSync(join(dir, CONFIG));
    symlinkSync("../other.yaml", join(dir, CONFIG));
    expect((await classify({ git, base, head: commit(), person })).paths).toEqual([CONFIG]);
  });

  test("moving a file out of a rule folder asks", async () => {
    const { dir, write, commit, git } = repo();
    write(".agents/skills/a.md", "export const session = 1;\n");
    const base = commit();
    mkdirSync(join(dir, "docs"), { recursive: true });
    renameSync(join(dir, ".agents/skills/a.md"), join(dir, "docs/a.md"));
    expect((await classify({ git, base, head: commit() })).paths).toEqual([".agents/skills/a.md"]);
  });
});

describe("merge.rule_files", () => {
  const person = (text: string) =>
    resolveRepositoryMergeSettings(parseRepositoryConfig(text)).ruleFilesForPerson;

  test("a folder that isn't listed needs a person", () => {
    expect(person(yaml())).toEqual([...EVERY]);
    expect(resolveRepositoryMergeSettings(undefined).ruleFilesForPerson).toEqual([...EVERY]);
    expect(person(choice('".rulecheck/**": checks'))).toEqual([".agents/**", ".paws/**"]);
    expect(person(choice('".rulecheck/**": person'))).toEqual([...EVERY]);
  });

  test("a file that doesn't load asks for every folder", () => {
    expect(person(`${choice('".agents/**": checks')}nope: 1\n`)).toEqual([...EVERY]);
  });

  test.each([
    ['"src/auth/**": checks', "/merge/rule_files"],
    ['".agents/**": nobody', "/merge/rule_files/.agents~1**"],
  ])("%s is refused with its place", (list, place) => {
    expect(parseRepositoryConfig(choice(list)).error).toContain(place);
  });
});

test("workflows of a configuration repository need a person, whatever its own file says", async () => {
  const { db, close } = await tempStore();
  try {
    await seed(
      db,
      (q) => q.orm.insert(q.t.workspace).values({ id: "w", name: "Acme", createdAt: 1 }),
      (q) =>
        q.orm.insert(q.t.workflowSource).values({ workspaceId: "w", repository: "Acme/Config" }),
    );
    const { ruleFilesForPerson } = resolveRepositoryMergeSettings(
      parseRepositoryConfig(choice('".paws/**": checks')),
    );
    const needs = async (name: string, path: string) =>
      (
        await change(
          {},
          { [path]: "a\n" },
          await db.run((q) =>
            personFilesSteps(q, { owner: "acme", repo: name }, ruleFilesForPerson, []),
          ),
        )
      ).paths;
    const flow = ".paws/workflows/support/default.yaml";
    expect(await needs("config", flow)).toEqual([flow]);
    expect(await needs("config", ".paws/notes")).toEqual([]);
    expect(await needs("widgets", flow)).toEqual([]);
  } finally {
    await close();
  }
});

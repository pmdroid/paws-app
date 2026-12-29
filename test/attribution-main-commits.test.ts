import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commitPatchIds, git, validateCandidateAttribution } from "../src/acp";
import type { GitCommitPolicy } from "../src/core";

const policy: GitCommitPolicy = {
  bot: {
    login: "paws-test[bot]",
    name: "Paws",
    email: "88+paws-test[bot]@users.noreply.github.com",
  },
  credit: null,
  session: null,
};
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const person = { name: "Pascal", email: "434505+pmdroid@users.noreply.github.com" };
const bot = { name: "paws-test[bot]", email: "88+paws-test[bot]@users.noreply.github.com" };

async function repository() {
  const tree = mkdtempSync(join(tmpdir(), "paws-attribution-main-"));
  roots.push(tree);
  const env = {
    PATH: "/usr/bin:/bin",
    HOME: tree,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  };
  const run = (args: string[], who = person) =>
    git(["-C", tree, ...args], {
      env: {
        ...env,
        GIT_AUTHOR_NAME: who.name,
        GIT_AUTHOR_EMAIL: who.email,
        GIT_COMMITTER_NAME: who.name,
        GIT_COMMITTER_EMAIL: who.email,
      },
    });
  const commit = async (file: string, message: string, who = person) => {
    writeFileSync(join(tree, file), message);
    await run(["add", "."], who);
    await run(["commit", "-qm", message], who);
    return (await run(["rev-parse", "HEAD"])).trim();
  };
  await run(["init", "-q", "-b", "main"]);
  const base = await commit("base.txt", "Base");
  await commit("main.txt", "A pull request merged by hand on main");
  const main = (await run(["rev-parse", "HEAD"])).trim();
  await run(["checkout", "-q", "-b", "paws/item"]);
  const head = await commit("item.txt", "The item's own work", bot);
  return { tree, env, run, commit, base, main, head };
}

test("a commit already on main doesn't count as the candidate's own commit", async () => {
  const r = await repository();
  await expect(validateCandidateAttribution(r.tree, r.base, r.head, policy, r.env)).rejects.toThrow(
    "attribution rejected",
  );
  await r.run(["update-ref", "refs/paws/upstream-main", r.main]);
  await validateCandidateAttribution(r.tree, r.base, r.head, policy, r.env);
});

test("a person's commit that is only on the branch is still rejected", async () => {
  const r = await repository();
  await r.run(["update-ref", "refs/paws/upstream-main", r.main]);
  const head = await r.commit("sneaky.txt", "A person's commit on the branch");
  await expect(validateCandidateAttribution(r.tree, r.base, head, policy, r.env)).rejects.toThrow(
    "attribution rejected",
  );
});

test("a person's commit Paws adopted passes by patch-id, also after a rebase onto newer main", async () => {
  const r = await repository();
  await r.run(["update-ref", "refs/paws/upstream-main", r.main]);
  const adopted = await r.commit("person.txt", "A person's commit Paws adopted");
  const ids = await commitPatchIds(r.tree, [adopted], r.env);
  expect(ids).toHaveLength(1);
  await validateCandidateAttribution(r.tree, r.base, adopted, policy, r.env, undefined, ids);
  await r.run(["checkout", "-q", "main"]);
  const newer = await r.commit("newer.txt", "Main moved");
  await r.run(["update-ref", "refs/paws/upstream-main", newer]);
  await r.run(["checkout", "-q", "paws/item"]);
  await r.run(["rebase", "-q", "main"], bot);
  const rebased = (await r.run(["rev-parse", "HEAD"])).trim();
  expect(rebased).not.toBe(adopted);
  await validateCandidateAttribution(r.tree, newer, rebased, policy, r.env, undefined, ids);
  const after = await r.commit("after.txt", "Agent work with the wrong author");
  await expect(
    validateCandidateAttribution(r.tree, newer, after, policy, r.env, undefined, ids),
  ).rejects.toThrow("attribution rejected");
});

test("adopted patch-ids don't cover a person's other commit or a merge commit", async () => {
  const r = await repository();
  await r.run(["update-ref", "refs/paws/upstream-main", r.main]);
  const adopted = await r.commit("person.txt", "A person's commit Paws adopted");
  const ids = await commitPatchIds(r.tree, [adopted], r.env);
  const other = await r.commit("other.txt", "A person's commit Paws never adopted");
  await expect(
    validateCandidateAttribution(r.tree, r.base, other, policy, r.env, undefined, ids),
  ).rejects.toThrow("attribution rejected");
  await r.run(["checkout", "-q", "-b", "side", adopted]);
  await r.commit("side.txt", "Side work", bot);
  await r.run(["checkout", "-q", "paws/item"]);
  await r.run(["reset", "-q", "--hard", adopted]);
  await r.run(["merge", "-q", "--no-ff", "-m", "Merge side", "side"]);
  const merge = (await r.run(["rev-parse", "HEAD"])).trim();
  expect(await commitPatchIds(r.tree, [merge], r.env)).toEqual([]);
  await expect(
    validateCandidateAttribution(r.tree, r.base, merge, policy, r.env, undefined, ids),
  ).rejects.toThrow("attribution rejected");
});

test("the runner worker leaves a non-bot commit to publication but still checks bot trailers", async () => {
  const r = await repository();
  const merged = await r.commit("person.txt", "A commit main gained during the turn");
  await validateCandidateAttribution(r.tree, r.base, merged, policy, r.env, undefined, [], true);
  await expect(validateCandidateAttribution(r.tree, r.base, merged, policy, r.env)).rejects.toThrow(
    "attribution rejected",
  );
  const trailer = await r.commit(
    "trailer.txt",
    "Work\n\nCo-authored-by: Eve <eve@example.test>",
    bot,
  );
  await expect(
    validateCandidateAttribution(r.tree, r.base, trailer, policy, r.env, undefined, [], true),
  ).rejects.toThrow("Co-authored-by");
});

async function updatedBranch(conflict = false) {
  const r = await repository();
  await r.run(["checkout", "-q", "main"]);
  const newer = await r.commit(conflict ? "item.txt" : "newer.txt", "Main moved");
  await r.run(["update-ref", "refs/paws/upstream-main", newer]);
  await r.run(["checkout", "-q", "paws/item"]);
  const merge = (...args: string[]) =>
    r.run(["merge", "-q", "--no-ff", "--no-edit", ...args]).catch(() => "conflict");
  return { ...r, newer, merge };
}

const validate = (r: { tree: string; main: string; env: object }, head: string) =>
  validateCandidateAttribution(r.tree, r.main, head, policy, r.env as NodeJS.ProcessEnv);

test("a person's clean Update-branch merge of main passes; an edited one doesn't", async () => {
  const r = await updatedBranch();
  await r.merge("main");
  await validate(r, (await r.run(["rev-parse", "HEAD"])).trim());
  await r.run(["reset", "-q", "--hard", r.head]);
  await r.merge("--no-commit", "main");
  writeFileSync(join(r.tree, "newer.txt"), "Main moved\nand one more line\n");
  await r.run(["commit", "-qam", "Merge branch 'main' into paws/item"]);
  await expect(validate(r, (await r.run(["rev-parse", "HEAD"])).trim())).rejects.toThrow(
    "attribution rejected",
  );
});

test("a merge of a branch that isn't on main, or one with resolved conflicts, is rejected", async () => {
  const r = await updatedBranch();
  await r.run(["checkout", "-q", "-b", "side", r.main]);
  await r.commit("side.txt", "Side work", bot);
  await r.run(["checkout", "-q", "paws/item"]);
  await r.merge("side");
  await expect(validate(r, (await r.run(["rev-parse", "HEAD"])).trim())).rejects.toThrow(
    "attribution rejected",
  );
  const c = await updatedBranch(true);
  expect(await c.merge("main")).toBe("conflict");
  writeFileSync(join(c.tree, "item.txt"), "Resolved by hand");
  await c.run(["commit", "-qam", "Merge branch 'main' into paws/item"]);
  await expect(validate(c, (await c.run(["rev-parse", "HEAD"])).trim())).rejects.toThrow(
    "attribution rejected",
  );
});

test("a member's commit GitHub holds on the branch is a base for the agent; the same identity made locally is not", async () => {
  const github = { name: "GitHub", email: "noreply@github.com" };
  const r = await updatedBranch(true);
  const remote = new Set<string>();
  const check = (base: string, head: string, member = async (sha: string) => remote.has(sha)) =>
    validateCandidateAttribution(r.tree, base, head, policy, r.env, undefined, [], false, member);
  expect(await r.merge("main")).toBe("conflict");
  writeFileSync(join(r.tree, "item.txt"), "Resolved by hand");
  await r.run(["add", "."]);
  await git(["-C", r.tree, "commit", "-qm", "Merge branch 'main' into paws/item"], {
    env: {
      ...r.env,
      GIT_AUTHOR_NAME: person.name,
      GIT_AUTHOR_EMAIL: person.email,
      GIT_COMMITTER_NAME: github.name,
      GIT_COMMITTER_EMAIL: github.email,
    },
  });
  const merged = (await r.run(["rev-parse", "HEAD"])).trim();
  await expect(check(r.main, merged)).rejects.toThrow("attribution rejected");
  remote.add(merged);
  await check(r.main, merged);
  const own = await r.commit("member.txt", "A member's own fix");
  remote.add(own);
  await check(r.main, own);
  const coauthored = await r.commit("eve.txt", "Fix\n\nCo-authored-by: Eve <eve@example.com>");
  remote.add(coauthored);
  await expect(check(r.main, coauthored)).rejects.toThrow("unexpected Co-authored-by");
  await r.run(["reset", "-q", "--hard", own]);
  const outsider = await r.commit("outsider.txt", "An outsider's fix", {
    name: "Other",
    email: "other@example.com",
  });
  await expect(check(r.main, outsider)).rejects.toThrow("attribution rejected");
  await r.run(["reset", "-q", "--hard", own]);
  const agent = await r.commit(
    "agent.txt",
    "Agent work\n\nCo-authored-by: Someone <s@example.com>",
    bot,
  );
  await expect(check(r.main, agent)).rejects.toThrow("Co-authored-by");
});

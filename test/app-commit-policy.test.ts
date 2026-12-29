import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  commitPolicyMessage,
  commitCoauthorTrailers,
  validateCommitAttribution,
  policyCoauthors,
  policyPullRequestCredit,
  type GitCommitPolicy,
} from "../src/core";
import { commitCheckpoint, git, runAgent, validateCandidateAttribution } from "../src/acp";
import {
  beginImplementRun,
  insertQueuedItem,
  saveRunCommitPolicy,
  getRun,
  getItemRunCommitPolicy,
  insertRun,
} from "../src/db";
import { tempHome, withHomeStore } from "./helpers";

const credit = {
  login: "steerer",
  name: "Task Steerer",
  email: "8+steerer@users.noreply.github.com",
};
const policy: GitCommitPolicy = {
  bot: {
    login: "paws-test[bot]",
    name: "Paws",
    email: "88+paws-test[bot]@users.noreply.github.com",
  },
  credit,
  session: "https://paws.example.com/dashboard/issues/01KDEXAMPLE0000000000000",
};
const SESSION = `Paws-Session: ${policy.session}`;
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

test("the policy credits exactly the delegating member with one trailer and one PR line", () => {
  expect(policyCoauthors(policy)).toEqual([credit]);
  expect(commitPolicyMessage("change", policy)).toBe(
    `change\n\nCo-authored-by: Task Steerer <8+steerer@users.noreply.github.com>\n${SESSION}\n`,
  );
  expect(policyPullRequestCredit(policy)).toBe("Credit: [@steerer](https://github.com/steerer)");
  expect(() => policyCoauthors({ ...policy, credit: undefined! })).toThrow(
    "Invalid verified GitHub coauthor",
  );
  expect(() => policyCoauthors({ ...policy, credit: { ...credit, login: "-bad" } })).toThrow(
    "Invalid verified GitHub coauthor",
  );
  expect(() =>
    policyCoauthors({ ...policy, credit: { ...credit, email: "not an email" } }),
  ).toThrow();
});

test("bot-only policy omits human credit and still rejects malformed identities", () => {
  const botOnly = { ...policy, credit: null, session: null };
  expect(policyCoauthors(botOnly)).toEqual([]);
  expect(commitPolicyMessage("change", botOnly)).toBe("change\n");
  expect(policyPullRequestCredit(botOnly)).toBe("");
  expect(() => policyCoauthors({ ...botOnly, bot: { ...policy.bot, email: "paws" } })).toThrow();
});

test("repeated consenting coauthor trailers are accepted but unknown coauthors are rejected", () => {
  const { bot } = policy;
  const metadata = [bot.name, bot.email, bot.name, bot.email];
  const trailer = `Co-authored-by: ${credit.name} <${credit.email}>`;
  const message = `Squashed change\n\n${trailer}\n${trailer}\n`;
  expect(() =>
    validateCommitAttribution(policy, metadata, commitCoauthorTrailers(message)),
  ).not.toThrow();
  expect(() =>
    validateCommitAttribution(
      policy,
      metadata,
      commitCoauthorTrailers(`${message}Co-authored-by: Unknown <unknown@example.test>\n`),
    ),
  ).toThrow("Co-authored-by trailers must match the consenting identities");
  expect(() =>
    validateCommitAttribution(
      policy,
      metadata,
      commitCoauthorTrailers(`${message}Co-Authored-By: Claude <noreply@anthropic.com>\n`),
      "0123456789abcdef0123456789abcdef01234567",
    ),
  ).toThrow(
    `Commit 0123456789ab has unexpected Co-authored-by: Claude <noreply@anthropic.com>; expected ${credit.name} <${credit.email}>.`,
  );
  expect(() =>
    validateCommitAttribution(
      policy,
      metadata,
      commitCoauthorTrailers("change\n\nCo-Authored-By: Claude <noreply@anthropic.com>\n"),
    ),
  ).toThrow(
    `A commit has unexpected Co-authored-by: Claude <noreply@anthropic.com> and is missing Co-authored-by: ${credit.name} <${credit.email}>; expected`,
  );
});

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "paws-attribution-"));
  roots.push(root);
  const home = join(root, "home");
  mkdirSync(home);
  const tree = join(root, "tree");
  const env = {
    PATH: "/usr/bin:/bin",
    HOME: home,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Original Human",
    GIT_AUTHOR_EMAIL: "human@example.invalid",
    GIT_COMMITTER_NAME: "Ambient VM",
    GIT_COMMITTER_EMAIL: "vm@example.invalid",
  };
  const invoke = (args: string[]) => git(["-C", tree, ...args], { env });
  await git(["init", "-b", "main", tree], { env });
  writeFileSync(join(tree, "base"), "ancestor");
  await invoke(["add", "."]);
  await invoke(["commit", "-m", "base"]);
  const base = (await invoke(["rev-parse", "HEAD"])).trim();
  return { root, home, tree, env, invoke, base };
}

async function agent(
  f: Awaited<ReturnType<typeof fixture>>,
  override = false,
  commitPolicy = policy,
  commits = true,
) {
  const script = join(f.root, `script-${override}.json`);
  writeFileSync(
    script,
    JSON.stringify({
      model: "fixture-model",
      steps: [
        { type: "fs_write", path: "change", content: "new" },
        ...(commits
          ? [
              { type: "terminal", command: "git", args: ["add", "."] },
              {
                type: "terminal",
                command: "git",
                args: [
                  "commit",
                  ...(override ? ["--author=Imposter <wrong@example.invalid>"] : []),
                  "-m",
                  commitPolicyMessage("agent commit", commitPolicy),
                ],
              },
            ]
          : []),
        { type: "end" },
      ],
    }),
  );
  return runAgent({
    role: "implementer",
    profile: { agent: "claude", model: "fixture-model" },
    itemId: "item",
    runId: "run",
    worktreePath: f.tree,
    pawsRoot: join(f.root, "paws"),
    home: f.home,
    env: f.env,
    command: process.execPath,
    args: [
      join(import.meta.dir, "../src/acp/testing/fake-agent.ts"),
      join(f.root, `result-${override}.json`),
      script,
    ],
    prompt: "Implement",
    commitPolicy,
  });
}

function checkpointCommit(tree: string, message: string, commitPolicy: GitCommitPolicy) {
  return commitCheckpoint(
    tree,
    commitPolicyMessage(message, commitPolicy),
    undefined,
    undefined,
    undefined,
    [],
    commitPolicy.bot,
  );
}

test("real ACP normal agent commit and recovery checkpoint share bot and one human trailer", async () => {
  const f = await fixture();
  const result = await agent(f);
  expect(result.errorMessage).toBeUndefined();
  const transcript = JSON.parse(await Bun.file(join(f.root, "result-false.json")).text());
  expect(JSON.stringify(transcript.prompts)).toContain(
    "End every new commit message with this exact block, once, as its last lines",
  );
  expect(JSON.stringify(transcript.prompts)).toContain(SESSION);
  const first = (await f.invoke(["rev-parse", "HEAD"])).trim();
  await validateCandidateAttribution(f.tree, f.base, first, policy, f.env);
  writeFileSync(join(f.tree, "repair"), "checkpoint");
  const recovery = await checkpointCommit(f.tree, "repair", policy);
  await validateCandidateAttribution(f.tree, f.base, recovery.sha!, policy, f.env);
  expect((await f.invoke(["show", "-s", "--format=%an", f.base])).trim()).toBe("Original Human");
  expect(
    (await f.invoke(["log", "--format=%B", `${f.base}..HEAD`])).match(/Co-authored-by:/g),
  ).toHaveLength(2);
  for (const sha of [first, recovery.sha!]) {
    const block = (await f.invoke(["show", "-s", "--format=%B", sha])).trim().split("\n\n").at(-1);
    expect(block).toBe(`Co-authored-by: ${credit.name} <${credit.email}>\n${SESSION}`);
  }
});

test("leftover work that Paws commits after the turn carries the session line once", async () => {
  const f = await fixture();
  writeFileSync(join(f.tree, "leftover"), "not committed by the agent");
  const result = await agent(f, false, policy, false);
  expect(result.errorMessage).toBeUndefined();
  expect(result.checkpoint?.committed).toBe(true);
  const message = await f.invoke(["show", "-s", "--format=%B", result.checkpoint!.sha!]);
  expect(message.trimEnd().split("\n").at(-1)).toBe(SESSION);
  expect(message.match(/Paws-Session:/g)).toHaveLength(1);
  await validateCandidateAttribution(f.tree, f.base, result.checkpoint!.sha!, policy, f.env);
});

test("a message that already holds a session line gets the policy's line once, or none", () => {
  const earlier = `Squashed\n\n${SESSION}\n\n* second commit\n\n${SESSION}\n`;
  const message = commitPolicyMessage(earlier, policy);
  expect(message.match(/Paws-Session:/g)).toHaveLength(1);
  expect(message.trimEnd().split("\n").at(-1)).toBe(SESSION);
  const id = "01KDEXAMPLE0000000000000";
  const published = commitPolicyMessage(earlier, { ...policy, session: id });
  expect(published).toEndWith(`\nPaws-Session: ${id}\n`);
  expect(published).not.toContain("paws.example.com");
  expect(commitPolicyMessage(earlier, { ...policy, session: null })).not.toContain("Paws-Session");
});

test("the attribution check judges only the credit, with and without a session line", () => {
  const { bot } = policy;
  const metadata = [bot.name, bot.email, bot.name, bot.email];
  for (const session of [policy.session, "01KDOTHER", null]) {
    const message = commitPolicyMessage("change", { ...policy, session });
    expect(() =>
      validateCommitAttribution(policy, metadata, commitCoauthorTrailers(message)),
    ).not.toThrow();
  }
});

test("bot-only ACP commits and checkpoints validate without granting unconsented credit", async () => {
  const f = await fixture();
  const botOnly = { ...policy, credit: null };
  const result = await agent(f, false, botOnly);
  expect(result.errorMessage).toBeUndefined();
  const transcript = JSON.parse(await Bun.file(join(f.root, "result-false.json")).text());
  expect(JSON.stringify(transcript.prompts)).toContain("Do not add human Co-authored-by trailers");
  writeFileSync(join(f.tree, "repair"), "checkpoint");
  const checkpoint = await checkpointCommit(f.tree, "repair", botOnly);
  await validateCandidateAttribution(f.tree, f.base, checkpoint.sha!, botOnly, f.env);
  expect(await f.invoke(["log", "--format=%B", `${f.base}..HEAD`])).not.toContain(
    "Co-authored-by:",
  );
  await git(["-C", f.tree, "commit", "--amend", "-m", commitPolicyMessage("unconsented", policy)], {
    env: {
      ...f.env,
      GIT_AUTHOR_NAME: "paws-test[bot]",
      GIT_AUTHOR_EMAIL: "88+paws-test[bot]@users.noreply.github.com",
      GIT_COMMITTER_NAME: "paws-test[bot]",
      GIT_COMMITTER_EMAIL: "88+paws-test[bot]@users.noreply.github.com",
    },
  });
  const head = (await f.invoke(["rev-parse", "HEAD"])).trim();
  await expect(validateCandidateAttribution(f.tree, f.base, head, botOnly, f.env)).rejects.toThrow(
    "attribution rejected",
  );
  expect((await f.invoke(["rev-parse", "HEAD"])).trim()).toBe(head);
});

test("explicit agent overrides reject without rewriting any candidate SHA", async () => {
  const f = await fixture();
  const result = await agent(f, true);
  expect(result.stopReason).toBe("error");
  expect(result.errorMessage).toContain("Repair metadata before verification");
  const head = (await f.invoke(["rev-parse", "HEAD"])).trim();
  await expect(validateCandidateAttribution(f.tree, f.base, head, policy, f.env)).rejects.toThrow();
  expect((await f.invoke(["rev-parse", "HEAD"])).trim()).toBe(head);
});

test("run attribution snapshot persists across reopen and cannot switch repair identities", async () => {
  const home = tempHome();
  roots.push(home);
  const { item, run } = await withHomeStore(home, async (db) => {
    const queued = await insertQueuedItem(db, { id: "item", now: 1 });
    const begun = await beginImplementRun(db, queued.id, 1);
    await saveRunCommitPolicy(db, begun.run.id, policy);
    return { item: queued, run: begun.run };
  });
  await withHomeStore(home, async (db) => {
    expect((await getRun(db, run.id))?.checkpoint?.commitPolicy).toEqual(policy);
    await insertRun(db, { itemId: item.id, now: 2 });
    expect(await getItemRunCommitPolicy(db, item.id)).toEqual(policy);
    await expect(
      saveRunCommitPolicy(db, run.id, { ...policy, credit: { ...credit, login: "other" } }),
    ).rejects.toThrow("cannot change");
  });
});

test("an agent rebase onto the run's main passes attribution only when that main is named", async () => {
  const f = await fixture();
  expect((await agent(f)).errorMessage).toBeUndefined();
  const head = (await f.invoke(["rev-parse", "HEAD"])).trim();
  await f.invoke(["checkout", "-q", "-b", "upstream", f.base]);
  writeFileSync(join(f.tree, "upstream"), "moved main");
  await f.invoke(["add", "."]);
  await f.invoke(["commit", "-m", "moved main"]);
  const main = (await f.invoke(["rev-parse", "HEAD"])).trim();
  const rebase = async (mainSha?: string) => {
    await f.invoke(["checkout", "-q", "-B", "main", head]);
    const script = join(f.root, `rebase-${mainSha ?? "none"}.json`);
    writeFileSync(
      script,
      JSON.stringify({
        model: "fixture-model",
        steps: [{ type: "terminal", command: "git", args: ["rebase", main] }, { type: "end" }],
      }),
    );
    return runAgent({
      role: "implementer",
      profile: { agent: "claude", model: "fixture-model" },
      itemId: "item",
      runId: `rebase-${mainSha ?? "none"}`,
      worktreePath: f.tree,
      pawsRoot: join(f.root, "paws"),
      home: f.home,
      env: f.env,
      command: process.execPath,
      args: [
        join(import.meta.dir, "../src/acp/testing/fake-agent.ts"),
        join(f.root, `rebase-result-${mainSha ?? "none"}.json`),
        script,
      ],
      prompt: "Rebase onto main",
      commitPolicy: policy,
      ...(mainSha ? { mainSha } : {}),
    });
  };
  expect({
    withoutMain: (await rebase()).errorMessage !== undefined,
    withMain: (await rebase(main)).errorMessage ?? null,
  }).toEqual({ withoutMain: true, withMain: null });
});

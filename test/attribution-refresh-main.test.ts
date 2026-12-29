import { fixtureRepositoryConfig } from "./fixture-agents";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, expect, test } from "bun:test";
import { git, worktreePath } from "../src/acp";
import { boundGitHubHost } from "../packages/plugin-github/src/host";
import {
  FakeClock,
  IDENTITY_REJECTION,
  type GitCommitPolicy,
  type RepositoryAccess,
} from "../src/core";
import {
  JobLoop,
  OutboxDispatcher,
  beginImplementRun,
  bindWorkItemRepository,
  getItemRunCommitPolicySteps,
  getWorkItem,
  insertQueuedItem,
  recordItemPullRequest,
} from "../src/db";
import { createFakeRepositoryAccess } from "../src/git";
import { createFakeGitHub, type GitHubClient } from "../packages/plugin-github/src/github";
import { Orchestrator } from "../src/loop";
import { KEEP_FOREIGN_COMMITS } from "../src/loop/attribution-return";
import { questionEffects } from "../src/loop/question-effects";
import { answerSteps, findOpenQuestion } from "../src/questions";
import { githubClient, repoLayout } from "./e2e-harness";
import { createGitRemote } from "./git-remote";
import { tempStore } from "./pglite";
import { forGitHub } from "./github-repository";

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});
const policy: GitCommitPolicy = {
  bot: {
    login: "paws-test[bot]",
    name: "Paws",
    email: "88+paws-test[bot]@users.noreply.github.com",
  },
  credit: null,
  session: null,
};
const person = { name: "Pascal", email: "434505+pmdroid@users.noreply.github.com" };
const bot = { name: "paws-test[bot]", email: "88+paws-test[bot]@users.noreply.github.com" };
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const ADDRESS = "https://paws.example.com/dashboard/issues/item";

async function fixture(
  client?: GitHubClient,
  commitPolicyForItem: () => Promise<GitCommitPolicy> = async () => policy,
) {
  const layout = await repoLayout("paws-attribution-refresh-");
  cleanups.push(layout.cleanup);
  const { db, close } = await tempStore();
  cleanups.push(close);
  const clock = new FakeClock(1_000);
  const repository = { owner: "pmdroid", repo: "paws-demo", remoteUrl: layout.bare };
  const orchestrator = new Orchestrator({
    readRepositoryConfig: fixtureRepositoryConfig,
    store: db,
    jobs: new JobLoop(db, clock),
    outbox: new OutboxDispatcher(db, clock),
    clock,
    pawsRoot: layout.pawsRoot,
    repositories: [repository],
    githubForRepository: forGitHub(() => ({
      appId: "1",
      installationId: "2",
      privateKeyPem: privateKey as string,
      client: client ?? githubClient(layout.bare, createFakeGitHub()),
    })),
    commitPolicyForItem,
  });
  cleanups.push(() => orchestrator.shutdown());
  await insertQueuedItem(db, { id: "item", now: 1_000 });
  await bindWorkItemRepository(db, "item", repository);
  const item = (await getWorkItem(db, "item"))!;
  const tree = worktreePath(layout.pawsRoot, "item");
  mkdirSync(path.dirname(tree), { recursive: true });
  await git(["clone", "-q", layout.bare, tree]);
  const run = async (args: string[], who = bot) =>
    (
      await git(["-C", tree, ...args], {
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: who.name,
          GIT_AUTHOR_EMAIL: who.email,
          GIT_COMMITTER_NAME: who.name,
          GIT_COMMITTER_EMAIL: who.email,
        },
      })
    ).trim();
  const commit = async (file: string, who = bot) => {
    writeFileSync(path.join(tree, file), file);
    await run(["add", file], who);
    await run(["commit", "-qm", file], who);
    return run(["rev-parse", "HEAD"]);
  };
  const base = await run(["rev-parse", "HEAD"]);
  await run(["update-ref", "refs/paws/upstream-main", base]);
  await run(["checkout", "-q", "-b", "paws/item"]);
  await commit("agent.txt");
  await run(["checkout", "-q", "main"]);
  await commit("merged-on-main.txt", person);
  await run(["push", "-q", "origin", "HEAD:main"]);
  const main = await run(["rev-parse", "HEAD"]);
  await run(["checkout", "-q", "paws/item"]);
  await run(["merge", "-q", "--no-ff", "-m", "Merge main", "main"]);
  const head = await run(["rev-parse", "HEAD"]);
  const internal = orchestrator as unknown as Record<string, (...args: unknown[]) => unknown>;
  const check = (candidate: string) =>
    internal.checkAttribution!(item, tree, base, candidate, policy) as Promise<void>;
  const returned = (sha: string, handoff?: string) =>
    internal.mergedMainHandoff!(
      item,
      `${IDENTITY_REJECTION} Rejected commit=${sha.slice(0, 12)} author=Pascal <${person.email}> committer=Pascal <${person.email}> failed=author,committer.`,
      handoff,
    ) as Promise<string | null>;
  return { db, internal, run, commit, main, head, check, returned };
}

test("a non-member's commit on the pull request branch asks once, and Keep verifies it again as accepted; Paws's own commits are not a question", async () => {
  const published = "e".repeat(40);
  const ours = new Set(["0123456789ab"]);
  const onBranch = new Set([...ours]);
  let inner: GitHubClient | undefined;
  const f = await fixture({
    async request(input) {
      if (input.path.includes("/git/ref/heads/paws/"))
        return { status: 200, body: { object: { type: "commit", sha: "f".repeat(40) } } };
      const compared = /\/compare\/([a-f0-9]+)\.\.\.(.+)$/.exec(input.path);
      if (compared) {
        const [, sha, branch] = compared;
        const has = branch === published ? ours.has(sha!) : onBranch.has(sha!);
        return { status: 200, body: { status: has ? "ahead" : "diverged", commits: [] } };
      }
      inner ??= githubClient("/nonexistent", createFakeGitHub());
      return inner.request(input);
    },
  });
  await beginImplementRun(f.db, "item", 1_000);
  await recordItemPullRequest(f.db, {
    itemId: "item",
    pullNumber: 7,
    pullUrl: null,
    openedAt: 1_000,
    published: { head: published, line: "" },
  });
  await f.run(["checkout", "-q", "paws/item"]);
  const foreign = await f.commit("theirs.txt", { name: "Other", email: "other@example.com" });
  const error = await f.check(foreign).then(
    () => null,
    (caught: Error) => caught,
  );
  expect(error?.message).toContain(`commit=${foreign.slice(0, 12)} author=Other`);
  const ask = async (rejected: Error) =>
    f.internal.askForeignCommits!((await getWorkItem(f.db, "item"))!, rejected);
  const rejection = (sha: string) => new Error(error!.message.replace(foreign.slice(0, 12), sha));
  await expect(ask(error!)).rejects.toThrow("attribution rejected");
  await expect(ask(rejection("0123456789ab"))).rejects.toThrow("attribution rejected");
  expect(await findOpenQuestion(f.db, "session")).toBeNull();
  onBranch.add(foreign.slice(0, 12));
  expect(await ask(error!)).toBeNull();
  const question = (await findOpenQuestion(f.db, "session"))!;
  expect(question.body).toContain("Someone else committed to `paws/item`");
  expect(question.options).toEqual([KEEP_FOREIGN_COMMITS, "Reset to Paws's head"]);
  expect((await getWorkItem(f.db, "item"))!.state).toBe("awaiting_input");
  /* Why: Asked already: the item no longer verifies, so the rejection stands instead of a second
   * ask.
   */
  await expect(ask(error!)).rejects.toThrow("attribution rejected");
  await expect(ask(new Error("GitHub is down"))).rejects.toThrow("GitHub is down");
  const reply = { sessionId: "session", deliveryId: "keep", body: KEEP_FOREIGN_COMMITS };
  await f.db.transaction((q) =>
    answerSteps(
      q,
      { ...reply, answeredBy: "pascal", now: 2_000 },
      questionEffects(f.db, { now: 2_000 }),
    ),
  );
  expect((await getWorkItem(f.db, "item"))!.state).toBe("verifying");
  await f.check(foreign);
  onBranch.add("0a0a0a0a0a0a");
  expect(await ask(rejection("0a0a0a0a0a0a"))).toBeNull();
  await f.db.transaction((q) =>
    answerSteps(
      q,
      {
        ...reply,
        deliveryId: "reset",
        body: "Reset to Paws's head",
        answeredBy: "pascal",
        now: 3_000,
      },
      questionEffects(f.db, { now: 3_000 }),
    ),
  );
  expect((await getWorkItem(f.db, "item"))!.state).toBe("failed");
});

test("a candidate that merged main newer than the stored snapshot passes once main is refreshed, and a non-bot commit off main is rejected", async () => {
  const f = await fixture();
  await f.check(f.head);
  expect(await f.run(["rev-parse", "refs/paws/upstream-main"])).toBe(f.main);
  const late = await f.commit("late.txt", { name: "Agent", email: "agent@example.test" });
  await expect(f.check(late)).rejects.toThrow("attribution rejected");
});

test("a failed refresh still rejects a candidate holding main commits past the stored snapshot", async () => {
  const f = await fixture({ request: () => Promise.reject(new Error("GitHub is unavailable")) });
  await expect(f.check(f.head)).rejects.toThrow("attribution rejected");
});

test("a runner rejection of a commit main gained during the turn returns the turn once", async () => {
  const f = await fixture();
  const handoff = (await f.returned(f.main))!;
  expect(handoff).toContain(`${f.main.slice(0, 12)} is on main now`);
  expect(await f.returned(f.main, handoff)).toBeNull();
  await f.run(["checkout", "-q", "-b", "local-main", f.main]);
  expect(await f.returned(await f.commit("unpushed.txt", person))).toBeNull();
});

async function storedFixture(
  client: GitHubClient,
  remote: RepositoryAccess = createFakeRepositoryAccess({}),
) {
  const { db, close } = await tempStore();
  cleanups.push(close);
  const clock = new FakeClock(1_000);
  const repository = {
    owner: "pmdroid",
    repo: "paws-demo",
    remoteUrl: "https://github.com/pmdroid/paws-demo.git",
  };
  const binding = {
    appId: "1",
    installationId: "2",
    privateKeyPem: privateKey as string,
    tokenProvider: { mode: "token" as const, tokenFor: async () => "token" },
    client,
  };
  const access: RepositoryAccess = {
    ...remote,
    gitAccess: (_repository, mode, call) => remote.gitAccess("acme/widgets", mode, call),
  };
  const orchestrator = new Orchestrator({
    readRepositoryConfig: fixtureRepositoryConfig,
    store: db,
    jobs: new JobLoop(db, clock),
    outbox: new OutboxDispatcher(db, clock),
    clock,
    pawsRoot: path.join("/tmp", "paws-stored-attribution"),
    repositories: [repository],
    remoteExecution: {} as NonNullable<
      ConstructorParameters<typeof Orchestrator>[0]["remoteExecution"]
    >,
    githubMirrors: false,
    githubForRepository: forGitHub(() => binding),
    codeHostForRepository: () => boundGitHubHost(binding, access),
    commitPolicyForItem: async () => policy,
  });
  cleanups.push(() => orchestrator.shutdown());
  await insertQueuedItem(db, { id: "item", now: 1_000 });
  await bindWorkItemRepository(db, "item", repository);
  const internal = orchestrator as unknown as Record<
    string,
    (...args: unknown[]) => Promise<unknown>
  >;
  return { db, internal };
}

test("a stored candidate is checked against main, and an outage never counts as a rejection", async () => {
  const remote = createGitRemote();
  cleanups.push(async () => remote.remove());
  remote.commit({ "main.txt": "On main\n" }, person);
  const work = remote.commit({ "work.txt": "Work\n" }, bot);
  remote.run(["update-ref", "refs/heads/work", work]);
  const client: GitHubClient = { request: async () => ({ status: 404, body: null }) };
  const { db, internal } = await storedFixture(client, remote.access);
  const check = async (base = remote.start) =>
    internal.checkAttribution!((await getWorkItem(db, "item"))!, "", base, work, policy);

  remote.run(["update-ref", "refs/heads/main", remote.start]);
  await expect(check()).rejects.toThrow("attribution rejected");
  remote.access.answers.read = { state: "unavailable", message: "Down" };
  await expect(check()).rejects.toThrow("Down");
  delete remote.access.answers.read;
  remote.run(["update-ref", "refs/heads/main", `${work}~1`]);
  await check();
});

test("a stored candidate's runner rejection of a commit on GitHub's main returns the turn once", async () => {
  const main = "d".repeat(40);
  let mainRead = true;
  const client: GitHubClient = {
    async request(input) {
      if (input.path.endsWith("/git/ref/heads/main"))
        return mainRead
          ? { status: 200, body: { object: { sha: main, type: "commit" } } }
          : { status: 502, body: null };
      if (input.path.endsWith(`/compare/${"b".repeat(12)}...${main}`))
        return { status: 200, body: { status: "ahead", commits: [{ sha: main }] } };
      if (input.path.endsWith(`/compare/${"e".repeat(12)}...${main}`))
        return { status: 200, body: { status: "diverged", commits: [{ sha: main }] } };
      return { status: 404, body: null };
    },
  };
  const { db, internal } = await storedFixture(client);
  const item = (await getWorkItem(db, "item"))!;
  const returned = (sha: string, handoff?: string) =>
    internal.mergedMainHandoff!(
      item,
      `${IDENTITY_REJECTION} Rejected commit=${sha.slice(0, 12)} author=Pascal <${person.email}> committer=Pascal <${person.email}> failed=author,committer.`,
      handoff,
    ) as Promise<string | null>;
  const handoff = (await returned("b".repeat(40)))!;
  expect(handoff).toContain(`${"b".repeat(12)} is on main now`);
  expect(await returned("b".repeat(40), handoff)).toBeNull();
  expect(await returned("e".repeat(40))).toBeNull();
  mainRead = false;
  expect(await returned("b".repeat(40))).toBeNull();
});

test("a work item stops writing its address once the repository isn't private, and then keeps the id", async () => {
  let resolve: () => Promise<GitCommitPolicy> = async () => ({ ...policy, session: ADDRESS });
  const f = await fixture(undefined, () => resolve());
  await beginImplementRun(f.db, "item", 1_000);
  const session = async () => {
    const item = (await getWorkItem(f.db, "item"))!;
    const { session: line } = (await f.internal.commitPolicy!(item)) as GitCommitPolicy;
    expect((await f.db.run((q) => getItemRunCommitPolicySteps(q, "item")))?.session).toBe(line);
    return line;
  };
  expect(await session()).toBe(ADDRESS);
  expect(await session()).toBe(ADDRESS);
  resolve = async () => ({ ...policy, session: "item" });
  expect(await session()).toBe("item");
  resolve = async () => ({ ...policy, session: ADDRESS });
  expect(await session()).toBe("item");
});

test("a saved address that can't be resolved again becomes the id", async () => {
  let resolve: () => Promise<GitCommitPolicy> = async () => ({ ...policy, session: ADDRESS });
  const f = await fixture(undefined, () => resolve());
  await beginImplementRun(f.db, "item", 1_000);
  const item = (await getWorkItem(f.db, "item"))!;
  await f.internal.commitPolicy!(item);
  resolve = () => Promise.reject(new Error("GitHub is unavailable"));
  expect(await f.internal.commitPolicy!(item)).toEqual({ ...policy, session: "item" });
});

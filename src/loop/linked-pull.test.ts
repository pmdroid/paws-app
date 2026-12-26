import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { getLinkedPullSteps, getWorkItemSteps } from "../db";
import type { Change, HostAnswer } from "../plugins";
import { createFakeTracker } from "../linear";
import { findOpenQuestion } from "../questions";
import { NEW_BRANCH_OPTION, takeLinkedPull } from "./linked-pull";
import { insertLinearSession, insertWorkItem, seed } from "../../test/pglite-fixtures";
import { tempStore } from "../../test/pglite";

const repository = { owner: "acme", repo: "paws", remoteUrl: "https://github.com/acme/paws.git" };
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

type Pull = {
  state?: Change["state"];
  title?: string;
  ref?: string;
  sha?: string;
  fork?: boolean;
  fails?: boolean;
};

const ready = <T>(value: T): HostAnswer<T> => ({ state: "ready", value });

function changesOf(pulls: Record<number, Pull>) {
  const change = (number: number): Change => ({
    ref: { repository: "acme/paws", number },
    url: `https://fake.example/acme/paws/changes/${number}`,
    title: pulls[number]!.title ?? "Fix",
    body: "",
    state: pulls[number]!.state ?? "open",
    author: null,
    head: { branch: pulls[number]!.ref ?? "feature", commit: pulls[number]!.sha ?? "abc123" },
    base: { branch: "main", commit: "0".repeat(40) },
    mergeCommit: null,
    createdAt: 1,
  });
  return {
    async read({ number }: Change["ref"]): Promise<HostAnswer<Change | null>> {
      if (pulls[number]?.fails) return { state: "unavailable", message: "The host is down." };
      return ready(pulls[number] ? change(number) : null);
    },
    async find(_repository: string, branch: string) {
      const own = Object.keys(pulls)
        .map(Number)
        .filter((number) => !pulls[number]!.fork);
      return ready(own.map(change).filter(({ head }) => head.branch === branch));
    },
  };
}

async function fixture(
  enabled: boolean,
  links: string[],
  pulls: Record<number, Pull>,
  push = true,
) {
  const { db, close } = await tempStore();
  closers.push(close);
  await insertWorkItem(db, "item");
  await insertLinearSession(db, "session");
  await seed(db, (q) =>
    q.orm.update(q.t.workItem).set({ sessionKey: "session" }).where(eq(q.t.workItem.id, "item")),
  );
  const tracker = createFakeTracker();
  tracker.issuePullRequests.set(
    "issue-item",
    links.map((link) => {
      const [name, number] = link.split("#");
      return { repository: name!, pullRequestNumber: Number(number) };
    }),
  );
  const posts: string[] = [];
  const run = async () =>
    takeLinkedPull({
      store: db,
      item: (await db.run((q) => getWorkItemSteps(q, "item")))!,
      repository,
      enabled: async () => enabled,
      tracker,
      changes: changesOf(pulls),
      canPush: async () => {
        if (!push) throw new Error("denied");
        return true;
      },
      signal: new AbortController().signal,
      post: async (body) => void posts.push(body),
      now: 10,
    });
  const linked = () => db.run((q) => getLinkedPullSteps(q, "item"));
  return { db, tracker, posts, run, linked };
}

test("one open pull request in the item's repository is recorded with its branch and head", async () => {
  const f = await fixture(true, ["acme/paws#12"], { 12: { ref: "feature", sha: "abc123" } });
  expect(await f.run()).toBe(true);
  expect(await f.linked()).toMatchObject({ number: 12, headBranch: "feature", headSha: "abc123" });
  expect(f.posts).toEqual([]);
});

test("a linked pull request from a fork, closed, elsewhere or unpushable is ignored with a reason", async () => {
  const links = ["acme/paws#12", "acme/paws#13", "acme/docs#4", "acme/paws#14"];
  const pulls = { 12: { fork: true }, 13: { state: "closed" as const }, 14: { fails: true } };
  const f = await fixture(true, links, pulls);
  expect(await f.run()).toBe(true);
  expect((await f.linked())?.number).toBeNull();
  expect(f.posts).toEqual([
    "#12 is from a fork; #13 is closed; acme/docs#4 is in another repository; #14 could not be read from GitHub, so Paws starts a new branch.",
  ]);
  const denied = await fixture(true, ["acme/paws#12"], { 12: {} }, false);
  expect(await denied.run()).toBe(true);
  expect((await denied.linked())?.number).toBeNull();
  expect(denied.posts).toEqual([
    "Paws's GitHub App can't push to #12, so Paws starts a new branch.",
  ]);
});

test("two eligible pull requests ask which to continue, and the answer is recorded", async () => {
  const f = await fixture(true, ["acme/paws#12", "acme/paws#15"], {
    12: { title: "First", ref: "one", sha: "a1" },
    15: { title: "Second", ref: "two", sha: "b2" },
  });
  expect(await f.run()).toBe(false);
  const question = await findOpenQuestion(f.db, "session");
  expect(question?.options).toEqual(["#12 First", "#15 Second", NEW_BRANCH_OPTION]);
  expect((await f.db.run((q) => getWorkItemSteps(q, "item")))?.state).toBe("awaiting_input");
  expect((await f.linked())?.candidates).toEqual([
    { number: 12, title: "First", headBranch: "one", headSha: "a1" },
    { number: 15, title: "Second", headBranch: "two", headSha: "b2" },
  ]);
  expect(await f.run()).toBe(false);
  const answer = (value: string) =>
    seed(f.db, (q) =>
      q.orm
        .update(q.t.question)
        .set({ status: "answered", answer: value })
        .where(eq(q.t.question.id, question!.id)),
    );
  await answer("3 commits ago, so use #15");
  expect(await f.run()).toBe(true);
  expect(await f.linked()).toMatchObject({ number: 15, headBranch: "two", headSha: "b2" });
});

test("a linked pull request question that is gone starts a new branch", async () => {
  const f = await fixture(true, ["acme/paws#12", "acme/paws#15"], { 12: {}, 15: {} });
  expect(await f.run()).toBe(false);
  const question = await findOpenQuestion(f.db, "session");
  await seed(f.db, (q) =>
    q.orm
      .update(q.t.workItemLinkedPull)
      .set({ questionId: null })
      .where(eq(q.t.workItemLinkedPull.questionId, question!.id)),
  );
  expect(await f.run()).toBe(true);
  expect(await f.linked()).toMatchObject({ number: null, candidates: null });
});

test("with the switch off no attachment is read and nothing is recorded", async () => {
  const f = await fixture(false, ["acme/paws#12"], { 12: {} });
  expect(await f.run()).toBe(true);
  expect(await f.run()).toBe(true);
  expect(f.tracker.issuePullRequestReads).toEqual([]);
  expect((await f.linked())?.number).toBeNull();
});

import { describe, expect, test } from "bun:test";
import { BranchMovedError, RepositoryUnavailableError } from "../git";
import {
  createFakeCodeHost,
  type Change,
  type CodeHost,
  type HostAnswer,
  type OpenChangeResult,
} from "../plugins";
import { PullRequestWithheldError } from "./publication";
import {
  ForeignPullError,
  publishChange,
  publishedMarker,
  type PublishChangeInput,
} from "./publish-change";

const BRANCH = "paws/contract";
const REPOSITORY = "acme/widgets";
const HEAD = "f".repeat(40);
const OLD = "e".repeat(40);
const MERGE = "a".repeat(40);
const member = { login: "Octocat", token: "member-token" };
const APPROVES =
  "Opened by the Paws GitHub App: @Octocat owns a changed path in CODEOWNERS and must approve it.";

function fixture(parts: Partial<CodeHost> = {}, changes: Partial<CodeHost["changes"]> = {}) {
  const { plugin, context, connection, remote } = createFakeCodeHost();
  const real = plugin.host(context, connection);
  const calls: string[] = [];
  const host = { ...real, ...parts };
  const spied = Object.fromEntries(
    Object.entries({ ...real.changes, ...changes }).map(([name, call]) => [
      name,
      (...args: unknown[]) => {
        calls.push(name);
        return (call as (...args: unknown[]) => unknown)(...args);
      },
    ]),
  ) as unknown as CodeHost["changes"];
  const add = (change: Partial<Omit<Change, "head">> & { head?: string; branch?: string } = {}) => {
    const number = remote.changes.length + 1;
    const { head = HEAD, branch = BRANCH, ...rest } = change;
    remote.changes.push({
      ref: { repository: REPOSITORY, number },
      url: `https://fake.example/${number}`,
      title: "Older title",
      body: "Older text",
      state: "open",
      author: null,
      head: { branch, commit: head },
      base: { branch: "main", commit: OLD },
      mergeCommit: rest.state === "merged" ? MERGE : null,
      createdAt: 0,
      ...rest,
    });
    return number;
  };
  const publish = (input: Partial<PublishChangeInput> = {}) =>
    publishChange({
      host: { ...host, changes: spied },
      repository: REPOSITORY,
      itemId: "item",
      issue: "ENG-7",
      title: "Add widgets",
      description: "Adds widgets.",
      evidence: "Closeout: accepted",
      head: HEAD,
      expected: null,
      changed: ["widgets.txt"],
      async push() {
        calls.push("push");
        remote.branches.set(BRANCH, HEAD);
        return { branch: BRANCH, head: HEAD };
      },
      ...input,
    });
  return { remote, calls, add, publish };
}

describe("publishing on a branch of Paws", () => {
  test("it pushes and opens one pull request, and a second try updates that one", async () => {
    const { remote, calls, publish } = fixture();
    expect(await publish()).toMatchObject({
      outcome: "published",
      branch: BRANCH,
      head: HEAD,
      pull: { number: 1, url: "https://fake.example/acme/widgets/changes/1" },
      evidence: "Closeout: accepted",
    });
    expect(remote.changes[0]).toMatchObject({ title: "Add widgets", base: { branch: "main" } });
    expect(remote.changes[0]!.body).toBe("Fixes ENG-7\n\nAdds widgets.\n\nCloseout: accepted\n");
    expect(await publish({ title: "Better title", ownPulls: [1] })).toMatchObject({
      outcome: "published",
      pull: { number: 1 },
    });
    expect(remote.changes).toHaveLength(1);
    expect(remote.changes[0]!.title).toBe("Better title");
    expect(calls).toEqual(["push", "open", "push", "open", "edit"]);
  });

  test("an open pull request of other work is left alone", async () => {
    const { remote, add, publish } = fixture();
    add();
    expect(await publish({ ownPulls: [] })).toEqual({
      outcome: "foreign",
      number: 1,
      url: "https://fake.example/1",
    });
    expect(remote.changes[0]).toMatchObject({ title: "Older title", body: "Older text" });
    expect(new ForeignPullError(BRANCH, 1, "https://fake.example/1").message).toBe(
      "Branch paws/contract already has open pull request #1 (https://fake.example/1), which belongs to other work. Paws did not push to the branch or change the pull request.",
    );
  });

  test("a pull request closed or merged at this commit is not opened again", async () => {
    const closed = fixture();
    closed.add({ state: "closed" });
    expect(await closed.publish()).toEqual({ outcome: "closed", number: 1 });
    const merged = fixture();
    merged.add({ state: "merged" });
    expect(await merged.publish()).toEqual({
      outcome: "merged",
      number: 1,
      url: "https://fake.example/1",
      commit: MERGE,
    });
    expect([...closed.remote.changes, ...merged.remote.changes]).toHaveLength(2);
  });

  test("one closed or merged at another commit doesn't stop a new one", async () => {
    const { remote, add, publish } = fixture();
    add({ state: "closed", head: OLD });
    add({ state: "merged", head: OLD });
    expect(await publish()).toMatchObject({ outcome: "published", pull: { number: 3 } });
    expect(remote.changes).toHaveLength(3);
  });

  test("no commits ahead of main means that there is nothing to open", async () => {
    const { remote, publish } = fixture();
    remote.branches.set("main", HEAD);
    expect(await publish()).toEqual({ outcome: "nothing_to_open" });
  });
});

describe("the pull request that Paws recorded", () => {
  test("an open one is updated even when the list doesn't show it yet", async () => {
    const { calls, add, publish } = fixture({}, { find: async () => ready([]) });
    add({ head: OLD });
    expect(await publish({ recordedPull: 1 })).toMatchObject({
      outcome: "published",
      pull: { number: 1 },
    });
    expect(calls).toEqual(["push", "read", "edit"]);
  });

  test("one merged at this commit counts, also when the list doesn't show it", async () => {
    const { calls, add, publish } = fixture({}, { find: async () => ready([]) });
    add({ state: "merged" });
    expect(await publish({ recordedPull: 1 })).toMatchObject({ outcome: "merged", number: 1 });
    expect(calls).toEqual(["push", "read"]);
  });

  test("one closed at this commit stays closed, unless another one merged this commit", async () => {
    const { add, publish } = fixture();
    add({ state: "closed" });
    expect(await publish({ recordedPull: 1 })).toEqual({ outcome: "closed", number: 1 });
    add({ state: "merged" });
    expect(await publish({ recordedPull: 1 })).toMatchObject({ outcome: "merged", number: 2 });
  });

  test("one merged at another commit or into another branch says nothing", async () => {
    for (const merged of [{ head: OLD }, { base: { branch: "release", commit: OLD } }]) {
      const { add, publish } = fixture();
      add({ state: "merged", branch: "paws/older", ...merged });
      expect(await publish({ recordedPull: 1 })).toMatchObject({
        outcome: "published",
        pull: { number: 2 },
      });
    }
  });

  test("an unreadable one stops the publication instead of opening a second", async () => {
    const down = { state: "unavailable", message: "GitHub HTTP 503" } as const;
    const { remote, publish } = fixture({}, { read: async () => down });
    await expect(publish({ recordedPull: 1 })).rejects.toBeInstanceOf(RepositoryUnavailableError);
    expect(remote.changes).toHaveLength(0);
  });
});

describe("a linked pull request", () => {
  test("it gets the push and one comment, and keeps its own text", async () => {
    const { remote, calls, add, publish } = fixture();
    add({ head: OLD });
    for (let round = 0; round < 2; round += 1)
      expect(await publish({ linkedPull: 1 })).toMatchObject({
        outcome: "published",
        pull: { number: 1, body: "Older text" },
      });
    const comments = remote.comments.get(1)!;
    expect(comments).toHaveLength(1);
    expect(comments[0]!.body).toContain("Adds widgets.");
    expect(comments[0]!.body).toEndWith(publishedMarker(HEAD));
    expect(calls).not.toContain("edit");
    expect(calls).not.toContain("open");
  });

  test("a closed or merged one gets no push", async () => {
    const closed = fixture();
    closed.add({ state: "closed" });
    expect(await closed.publish({ linkedPull: 1 })).toEqual({ outcome: "closed", number: 1 });
    const merged = fixture();
    merged.add({ state: "merged" });
    expect(await merged.publish({ linkedPull: 1 })).toMatchObject({ outcome: "merged", number: 1 });
    expect([...closed.calls, ...merged.calls]).toEqual(["read", "read"]);
  });
});

describe("the person who delegated", () => {
  const reviewers = () => {
    const asked: string[][] = [];
    const requestReviewers: NonNullable<CodeHost["requestReviewers"]> = async (_change, logins) => {
      asked.push([...logins]);
      return ready(null);
    };
    return { asked, requestReviewers };
  };

  test("they open it themselves and are not asked to review it", async () => {
    const { asked, requestReviewers } = reviewers();
    const { remote, publish } = fixture({ requestReviewers });
    const published = await publish({ member, reviewer: "octocat" });
    expect(remote.changes[0]!.author).toEqual({ login: "Octocat", bot: false });
    expect(published).toMatchObject({
      evidence: "Closeout: accepted\n\nOpened by @Octocat, who delegated it.",
    });
    expect(asked).toEqual([]);
  });

  test("Paws opens it when their token is refused, says so and asks them to review", async () => {
    const { asked, requestReviewers } = reviewers();
    const memberRefused = "GitHub refused Octocat's token (403).";
    const { plugin, context, connection, remote } = createFakeCodeHost();
    const { changes } = plugin.host(context, connection);
    remote.branches.set(BRANCH, HEAD);
    const { publish } = fixture(
      { requestReviewers },
      {
        async open({ member: _refused, ...input }): Promise<OpenChangeResult> {
          const opened = await changes.open(input);
          return opened.outcome === "opened" ? { ...opened, memberRefused } : opened;
        },
        edit: changes.edit,
      },
    );
    const published = await publish({ member, reviewer: "octocat" });
    const line = "Opened by the Paws GitHub App: GitHub refused @Octocat's token.";
    expect(published).toMatchObject({
      outcome: "published",
      memberRefused,
      evidence: `Closeout: accepted\n\n${line}`,
    });
    expect(remote.changes[0]!.body).toContain(line);
    expect(remote.changes[0]!.body).not.toContain("who delegated it");
    expect(asked).toEqual([["octocat"]]);
  });

  test("Paws opens it when they must approve a changed path", async () => {
    const asked: unknown[] = [];
    const codeOwners: NonNullable<CodeHost["codeOwners"]> = async (...input) => {
      asked.push(input.slice(0, 3));
      return ready(["octocat"]);
    };
    const { remote, publish } = fixture({ codeOwners });
    expect(await publish({ member })).toMatchObject({
      evidence: `Closeout: accepted\n\n${APPROVES}`,
    });
    expect(remote.changes[0]!.author).toEqual({ login: "fake-host[bot]", bot: true });
    expect(asked).toEqual([[REPOSITORY, HEAD, ["widgets.txt"]]]);
  });

  test("a failed review request keeps the new pull request", async () => {
    const { publish } = fixture({
      async requestReviewers() {
        throw new Error("connection reset");
      },
    });
    expect(await publish({ reviewer: "octocat" })).toMatchObject({
      outcome: "published",
      pull: { number: 1 },
    });
  });
});

describe("a host that doesn't open it", () => {
  const failing = (result: OpenChangeResult, find?: CodeHost["changes"]["find"]) =>
    fixture({}, { open: async () => result, ...(find ? { find } : {}) });
  const down = { state: "unavailable", message: "GitHub HTTP 502" } as const;
  const failed = { outcome: "unavailable", message: "GitHub HTTP 502" } as const;

  test("one that only fails to open uses up an attempt, and one that is down waits", async () => {
    const opening = await failing(failed)
      .publish()
      .catch((error: unknown) => error);
    expect(opening).toBeInstanceOf(Error);
    expect(opening).not.toBeInstanceOf(RepositoryUnavailableError);
    expect((opening as Error).message).toBe("opening the pull request failed: GitHub HTTP 502");
    await expect(failing(failed, async () => down).publish()).rejects.toBeInstanceOf(
      RepositoryUnavailableError,
    );
  });

  test("a refusal shows the host's reason", async () => {
    const { publish } = failing({ outcome: "refused", message: "Validation Failed" });
    await expect(publish()).rejects.toThrow("opening the pull request failed: Validation Failed");
  });

  test("a head from before the push waits, and any other head stops the work", async () => {
    for (const head of [null, OLD])
      await expect(
        failing({ outcome: "head_moved", head }).publish({ expected: OLD }),
      ).rejects.toBeInstanceOf(RepositoryUnavailableError);
    await expect(
      failing({ outcome: "head_moved", head: MERGE }).publish({ expected: OLD }),
    ).rejects.toBeInstanceOf(BranchMovedError);
  });

  test("a withheld text names the open pull request when there is one", async () => {
    const withheld = async (): Promise<never> => {
      throw new PullRequestWithheldError(null);
    };
    const { add, publish } = fixture({}, { open: withheld });
    expect(await publish()).toEqual({ outcome: "withheld", number: null });
    add();
    expect(await publish()).toEqual({ outcome: "withheld", number: 1 });
  });
});

function ready<T>(value: T): HostAnswer<T> {
  return { state: "ready", value };
}

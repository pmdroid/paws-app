import { describe, expect, test } from "bun:test";
import { getWorkItem, insertItemContinuationSteps, type Db, type WorkItemRecord } from "../src/db";
import {
  openPullRequest,
  readBranchWork,
  type GitHubClient,
} from "../packages/plugin-github/src/github";
import { implementPrompt, worktreeBranch } from "../src/loop";
import { tempStore } from "./pglite";
import { startTestWork, testIssue } from "./start-work";

const tokenProvider = { mode: "token" as const, tokenFor: async () => "token" };

type Call = { method: string; path: string; body?: unknown };

function fakeClient(
  routes: Record<string, { status: number; body: unknown }>,
): GitHubClient & { calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    async request(input) {
      calls.push({ method: input.method, path: input.path, body: input.body });
      const key = Object.keys(routes).find((route) => {
        const [method, prefix] = route.split(" ");
        return method === input.method && input.path.startsWith(prefix!);
      });
      if (key === undefined) throw new Error(`unexpected ${input.method} ${input.path}`);
      return { status: routes[key]!.status, body: routes[key]!.body, headers: new Headers() };
    },
  } as GitHubClient & { calls: Call[] };
}

describe("work that continues an earlier branch", () => {
  async function continuing(db: Db) {
    const earlier = await startTestWork(db, testIssue("ENG-9", { title: "Fix the header" }));
    const branch = worktreeBranch(earlier);
    const next = await startTestWork(
      db,
      testIssue("ENG-10", { id: "more", title: "Fix the header" }),
    );
    await db.run((q) => insertItemContinuationSteps(q, next.id, earlier.id, branch));
    return { earlier, branch, item: (await getWorkItem(db, next.id))! };
  }

  const open = (item: WorkItemRecord, client: GitHubClient) =>
    openPullRequest({
      issue: item.key,
      branchKey: worktreeBranch(item).slice("paws/".length),
      owner: "o",
      repo: "r",
      evidence: "",
      client,
      tokenProvider,
    });

  test("works on that branch, says so to the agent and reuses its open pull request", async () => {
    const { db, close } = await tempStore();
    try {
      const { earlier, branch, item } = await continuing(db);
      expect(item.continuesItemId).toBe(earlier.id);
      expect(item.continuesBranch).toBe(branch);
      expect(worktreeBranch(item)).toBe(branch);
      const prompt = implementPrompt({
        identifier: item.key,
        title: "Fix the header",
        continuesBranch: item.continuesBranch!,
      });
      expect(prompt).toContain("This continues earlier work on this issue.");
      expect(prompt).toContain(`\`${branch}\``);
      expect(implementPrompt({ identifier: item.key, title: "Fix the header" })).not.toContain(
        "continues earlier work",
      );

      const client = fakeClient({
        "POST /repos/o/r/pulls": {
          status: 422,
          body: { message: "A pull request already exists" },
        },
        "GET /repos/o/r/pulls?": { status: 200, body: [{ number: 1056 }] },
        "PATCH /repos/o/r/pulls/1056": {
          status: 200,
          body: { number: 1056, html_url: "https://github.com/o/r/pull/1056", body: "" },
        },
      });
      expect((await open(item, client)).number).toBe(1056);
      expect(client.calls[0]).toMatchObject({ method: "POST", body: { head: branch } });
      expect(client.calls.map((call) => call.method)).toEqual(["POST", "GET", "PATCH"]);
    } finally {
      await close();
    }
  });

  test("opens a new pull request from that branch when the earlier one is closed", async () => {
    const { db, close } = await tempStore();
    try {
      const { branch, item } = await continuing(db);
      const client = fakeClient({
        "POST /repos/o/r/pulls": {
          status: 201,
          body: { number: 1065, html_url: "https://github.com/o/r/pull/1065", body: "" },
        },
      });
      expect((await open(item, client)).number).toBe(1065);
      expect(client.calls).toEqual([
        expect.objectContaining({
          method: "POST",
          body: expect.objectContaining({ head: branch }),
        }),
      ]);
    } finally {
      await close();
    }
  });

  test("other work gets a branch of its own", async () => {
    const { db, close } = await tempStore();
    try {
      const { earlier, branch } = await continuing(db);
      const other = await startTestWork(db, testIssue("ENG-11", { title: "Fix the footer" }));
      expect(earlier.continuesBranch).toBeNull();
      expect(other.continuesItemId).toBeNull();
      expect(other.continuesBranch).toBeNull();
      expect(worktreeBranch(other)).not.toBe(branch);
    } finally {
      await close();
    }
  });
});

describe("readBranchWork", () => {
  test("reads the latest pull request state and the commits main lacks", async () => {
    const read = (pulls: unknown[], compare: { status: number; body: unknown }) =>
      readBranchWork({
        client: fakeClient({
          "GET /repos/o/r/pulls?": { status: 200, body: pulls },
          "GET /repos/o/r/compare/": compare,
        }),
        owner: "o",
        repo: "r",
        branch: "paws/eng-9",
        tokenProvider,
      });
    expect(await read([{ state: "open" }], { status: 200, body: { ahead_by: 6 } })).toEqual({
      pull: "open",
      commits: 6,
    });
    expect(
      await read([{ state: "closed", merged_at: null }], { status: 200, body: { ahead_by: 2 } }),
    ).toEqual({ pull: "closed", commits: 2 });
    expect(
      await read([{ state: "closed", merged_at: "2026-10-28T00:00:00Z" }], {
        status: 200,
        body: { ahead_by: 3 },
      }),
    ).toEqual({ pull: "merged", commits: 3 });
    expect(await read([], { status: 404, body: {} })).toEqual({ pull: null, commits: 0 });
  });
});

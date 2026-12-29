import { describe, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { GitCommandError } from "../../src/git";
import { GitHubHttpError } from "../../packages/plugin-github/src/host-fault";
import {
  capCommitMessage,
  fakeMergeReadiness,
  rebaseOntoMain,
  type GitHubClient,
} from "../../packages/plugin-github/src/github";
import { pushBranch } from "../../packages/plugin-github/src/github";
import { MergeCallError } from "../../src/merge";
import { readPullFacts, squashPull, type LaneInput } from "./merge-lane";
import {
  commitFile,
  creds,
  exec,
  lane,
  mergingClient,
  networkExec,
  oneClone,
  readinessHead,
  remoteBranch,
  revParse,
  showMain,
  timedOut,
  twoClones,
} from "./repositories";

const openThread = {
  id: "PRRT_1",
  isResolved: false,
  comments: {
    nodes: [
      {
        url: "https://github.com/acme/app/pull/8#discussion_r1",
        body: "Rename this.",
        author: { __typename: "User", login: "octocat" },
      },
    ],
    totalCount: 1,
    pageInfo: { hasNextPage: false },
  },
};

describe("merge lane: read facts, rebase, squash with the expected head", () => {
  for (const scenario of ["failed CI", "unreadable gates", "closed PR", "moved PR head"]) {
    test(`reading the facts with ${scenario} reports it and merges nothing`, async () => {
      const repo = await oneClone();
      try {
        await commitFile(repo.work, "file.txt", "candidate\n");
        const client = mergingClient(repo.bare, []);
        let merges = 0;
        const guarded: GitHubClient = {
          async request(req) {
            if (req.path === "/graphql" && readinessHead(req) !== undefined) {
              if (scenario === "unreadable gates") return { status: 403, body: {} };
              const body = fakeMergeReadiness(readinessHead(req)!);
              const repository = body.data.repository;
              if (scenario === "failed CI")
                repository.object.statusCheckRollup.contexts.nodes = [
                  { name: "ci", conclusion: "FAILURE" },
                ];
              return { status: 200, body };
            }
            if (req.path.endsWith("/merge")) merges += 1;
            return client.request(req);
          },
        };
        const read = await readPullFacts({
          ...lane(repo, guarded, 8),
          sleep: async () => {},
          ...(scenario === "closed PR" ? { pullState: "closed" } : {}),
          ...(scenario === "moved PR head" ? { pullHead: "b".repeat(40) } : {}),
        });
        expect(read.kind).toBe("facts");
        if (read.kind !== "facts") return;
        expect(read.containsMain).toBe(true);
        expect(read.readiness.outcome).toBe(
          scenario === "moved PR head"
            ? "sha_moved"
            : scenario === "failed CI"
              ? "ci_failed"
              : "blocked",
        );
        expect(merges).toBe(0);
      } finally {
        await repo.cleanup();
      }
    });
  }

  test("reading the facts neither rebases nor pushes, and sees when main moved", async () => {
    const repo = await twoClones();
    try {
      const client = mergingClient(repo.bare, []);
      await commitFile(repo.wtA, "file.txt", "candidate\n");
      await pushBranch({
        expected: null,
        ...creds(client),
        worktree: repo.wtA,
        issue: "ENG-8",
        remoteUrl: repo.bare,
      });
      const head = await revParse(repo.wtA, "HEAD");
      const first = await readPullFacts(lane({ ...repo, work: repo.wtA }, client, 8));
      expect(first).toMatchObject({ kind: "facts", head, containsMain: true });

      await commitFile(repo.wtB, "other.txt", "new main\n");
      await exec("git", ["-C", repo.wtB, "push", "origin", "HEAD:main"]);
      const second = await readPullFacts(lane({ ...repo, work: repo.wtA }, client, 8));
      expect(second).toMatchObject({ kind: "facts", head, containsMain: false });
      expect(await revParse(repo.wtA, "HEAD")).toBe(head);
      expect(await remoteBranch(repo.bare, "paws/ENG-8")).toBe(head);
    } finally {
      await repo.cleanup();
    }
  });

  test("with mirrors off, overlap reads the changed files from GitHub's compare", async () => {
    const repo = await twoClones();
    try {
      const merging = mergingClient(repo.bare, []);
      const compared: string[] = [];
      let mainFiles = ["file.txt"];
      const client: GitHubClient = {
        async request(req) {
          const compare = /\/compare\/([0-9a-f]+)\.\.\.([0-9a-f]+)/.exec(req.path);
          if (!compare) return merging.request(req);
          compared.push(`${compare[1]}...${compare[2]}`);
          const toMain = compare[2] === (await remoteBranch(repo.bare, "main"));
          return {
            status: 200,
            body: {
              merge_base_commit: { sha: "b".repeat(40) },
              files: (toMain ? mainFiles : ["file.txt"]).map((filename) => ({ filename })),
            },
          };
        },
      };
      await commitFile(repo.wtA, "file.txt", "candidate\n");
      await pushBranch({
        expected: null,
        ...creds(client),
        worktree: repo.wtA,
        issue: "ENG-8",
        remoteUrl: repo.bare,
      });
      await commitFile(repo.wtB, "other.txt", "new main\n");
      await exec("git", ["-C", repo.wtB, "push", "origin", "HEAD:main"]);
      const head = await revParse(repo.wtA, "HEAD");
      const main = await remoteBranch(repo.bare, "main");
      const input = {
        ...lane({ ...repo, work: repo.wtA }, client, 8),
        overlap: { packages: [], anyFiles: false },
        fromGitHub: true,
      };

      const shared = await readPullFacts(input);
      expect(shared).toMatchObject({ kind: "facts", apart: false, shared: ["file.txt"] });
      expect(new Set(compared)).toEqual(new Set([`${head}...${main}`, `${main}...${head}`]));

      mainFiles = ["other.txt"];
      expect(await readPullFacts(input)).toMatchObject({ kind: "facts", shared: [] });
    } finally {
      await repo.cleanup();
    }
  });

  test("pending CI and unresolved threads are read once, without sleeping", async () => {
    const repo = await oneClone();
    try {
      await commitFile(repo.work, "file.txt", "candidate\n");
      let sleeps = 0;
      let threads = false;
      const client = mergingClient(repo.bare, []);
      const reading: GitHubClient = {
        async request(req) {
          const head = req.path === "/graphql" ? readinessHead(req) : undefined;
          if (head === undefined) return client.request(req);
          const body = fakeMergeReadiness(head);
          if (threads)
            body.data.repository.pullRequest.reviewThreads = {
              nodes: [openThread, { ...openThread, isResolved: true }],
              pageInfo: { hasNextPage: false, endCursor: null },
            };
          else
            body.data.repository.object.statusCheckRollup.contexts.nodes = [
              { name: "ci", conclusion: null },
            ];
          return { status: 200, body };
        },
      };
      const input = { ...lane(repo, reading, 8), sleep: async () => void (sleeps += 1) };
      const pending = await readPullFacts(input);
      expect(pending).toMatchObject({
        kind: "facts",
        readiness: { outcome: "pending", message: "Waiting for checks: ci." },
      });
      threads = true;
      const open = await readPullFacts(input);
      expect(open).toMatchObject({
        kind: "facts",
        readiness: { outcome: "pending", unresolvedThreads: 1 },
      });
      expect(sleeps).toBe(0);
    } finally {
      await repo.cleanup();
    }
  });

  test("refuses a dirty worktree before minting a token", async () => {
    const repo = await oneClone();
    await writeFile(path.join(repo.work, "dirty.txt"), "wip\n");
    let calls = 0;
    const client: GitHubClient = {
      async request() {
        calls += 1;
        return { status: 500, body: {} };
      },
    };
    const read = await readPullFacts(lane(repo, client, 6));
    expect(read).toMatchObject({ kind: "stopped", result: { outcome: "dirty" } });
    expect(calls).toBe(0);
    await repo.cleanup();
  });

  test("the merge signs in again after the reads, for merging", async () => {
    const repo = await oneClone();
    try {
      await commitFile(repo.work, "file.txt", "one\n");
      const issued: string[] = [];
      let merged = "";
      const merging = mergingClient(repo.bare, [], () => ({
        status: 200,
        body: { merged: true, sha: "merged" },
      }));
      const input = {
        ...lane(
          repo,
          {
            request(req) {
              if (req.path.endsWith("/merge")) merged = req.token;
              return merging.request(req);
            },
          },
          8,
        ),
        tokenProvider: {
          mode: "token" as const,
          async tokenFor(purpose: string) {
            issued.push(purpose);
            return `ghs_${issued.length}`;
          },
        },
      };
      const read = await readPullFacts(input);
      if (read.kind !== "facts") throw new Error("facts were not read");
      expect((await squashPull(input, read, "accepted")).merged).toBe(true);
      expect(merged).toBe(`ghs_${issued.length}`);
      expect(issued.at(-1)).toBe("merge");
    } finally {
      await repo.cleanup();
    }
  });

  test("squash carries the expected head, and GitHub's 409 is a moved head, not a retry", async () => {
    const repo = await oneClone();
    try {
      await commitFile(repo.work, "file.txt", "one\n");
      let merges = 0;
      const shas: string[] = [];
      const client = mergingClient(repo.bare, [], (req) => {
        merges += 1;
        shas.push((req.body as { sha: string }).sha);
        input.pullHead = "b".repeat(40);
        return { status: 409, body: { message: "Head branch was modified" } };
      });
      const input: LaneInput = lane(repo, client, 8);
      const head = await revParse(repo.work, "HEAD");
      const result = await squashPull(
        input,
        { head, base: await remoteBranch(repo.bare, "main") },
        "accepted",
      );
      expect(result).toMatchObject({ merged: false, outcome: "sha_moved", head });
      expect(merges).toBe(1);
      expect(shas).toEqual([head]);
    } finally {
      await repo.cleanup();
    }
  });

  test("a rate-limited squash stops for the merge job to wait, not an unknown outcome", async () => {
    const repo = await oneClone();
    try {
      await commitFile(repo.work, "file.txt", "one\n");
      let merges = 0;
      const limited = (): never => {
        throw new GitHubHttpError({
          status: 403,
          body: { message: "API rate limit exceeded for installation ID 2" },
          rateLimitResetAt: Date.now() + 60_000,
        });
      };
      const merging = mergingClient(repo.bare, [], () => {
        merges += 1;
        return limited();
      });
      const client: GitHubClient = {
        request: async (req) => (merges > 0 ? limited() : merging.request(req)),
      };
      const head = await revParse(repo.work, "HEAD");
      const failure = await squashPull(
        lane(repo, client, 8),
        { head, base: await remoteBranch(repo.bare, "main") },
        "accepted",
      ).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(MergeCallError);
      const { retryAfterMs = 0 } = failure as MergeCallError;
      expect(retryAfterMs).toBeGreaterThan(50_000);
      expect(retryAfterMs).toBeLessThan(62_000);
      expect(merges).toBe(1);
    } finally {
      await repo.cleanup();
    }
  });

  test("main moving after the facts were read stops the squash before GitHub is asked", async () => {
    const repo = await twoClones();
    try {
      let merges = 0;
      const client = mergingClient(repo.bare, [], () => {
        merges += 1;
        return null;
      });
      await commitFile(repo.wtA, "file.txt", "candidate\n");
      await pushBranch({
        expected: null,
        ...creds(client),
        worktree: repo.wtA,
        issue: "ENG-8",
        remoteUrl: repo.bare,
      });
      const input = lane({ ...repo, work: repo.wtA }, client, 8);
      const read = await readPullFacts(input);
      if (read.kind !== "facts") throw new Error("facts were not read");
      expect(read.containsMain).toBe(true);
      await commitFile(repo.wtB, "other.txt", "new main\n");
      await exec("git", ["-C", repo.wtB, "push", "origin", "HEAD:main"]);
      const moved = await remoteBranch(repo.bare, "main");
      const result = await squashPull(input, read, "accepted");
      expect(result).toMatchObject({
        merged: false,
        outcome: "sha_moved",
        base: moved,
        head: read.head,
        message: "main moved before merge",
      });
      expect(merges).toBe(0);
    } finally {
      await repo.cleanup();
    }
  });

  for (const scenario of ["CI failing", "a review thread opening"] as const)
    test(`${scenario} on the read just before the squash stops the merge`, async () => {
      const repo = await oneClone();
      try {
        await commitFile(repo.work, "file.txt", "candidate\n");
        let merges = 0;
        let reads = 0;
        const client = mergingClient(repo.bare, [], () => {
          merges += 1;
          return null;
        });
        const changing: GitHubClient = {
          async request(req) {
            const head = req.path === "/graphql" ? readinessHead(req) : undefined;
            if (head === undefined) return client.request(req);
            reads += 1;
            const body = fakeMergeReadiness(head);
            if (reads > 1 && scenario === "CI failing")
              body.data.repository.object.statusCheckRollup.contexts.nodes = [
                { name: "ci", conclusion: "FAILURE" },
              ];
            if (reads > 1 && scenario === "a review thread opening")
              body.data.repository.pullRequest.reviewThreads = {
                nodes: [openThread],
                pageInfo: { hasNextPage: false, endCursor: null },
              };
            return { status: 200, body };
          },
        };
        const input = { ...lane(repo, changing, 8), sleep: async () => {} };
        const read = await readPullFacts(input);
        if (read.kind !== "facts") throw new Error("facts were not read");
        expect(read.readiness.outcome).toBe("ready");
        const result = await squashPull(input, read, "accepted");
        expect(merges).toBe(0);
        expect(result).toMatchObject({ merged: false, outcome: "blocked", head: read.head });
        expect(result.readiness).toMatchObject(
          scenario === "CI failing"
            ? { outcome: "ci_failed", failedChecks: [{ name: "ci" }] }
            : { outcome: "pending", unresolvedThreads: 1 },
        );
      } finally {
        await repo.cleanup();
      }
    });

  test("a 60 KB summary is cut to a 32 KB commit message ending with the truncation line", async () => {
    const repo = await oneClone();
    try {
      await commitFile(repo.work, "file.txt", "one\n");
      let message = "";
      const client = mergingClient(repo.bare, [], (req) => {
        message = (req.body as { commit_message: string }).commit_message;
        return { status: 200, body: { merged: true, sha: "merged" } };
      });
      const result = await squashPull(
        lane(repo, client, 8),
        { head: await revParse(repo.work, "HEAD"), base: await remoteBranch(repo.bare, "main") },
        "é".repeat(30 * 1024),
      );
      expect(result.merged).toBe(true);
      expect(Buffer.byteLength(message)).toBeLessThanOrEqual(32 * 1024);
      expect(message.startsWith("Fixes ENG-8")).toBe(true);
      expect(message.endsWith("\n… message truncated by Paws")).toBe(true);
    } finally {
      await repo.cleanup();
    }
  });

  test("a cut message keeps its last block of trailers", () => {
    const trailers =
      "Co-authored-by: Ada <ada@acme.dev>\nPaws-Session: https://paws.example.com/dashboard/issues/01KD";
    const cut = capCommitMessage(`Fixes ENG-8\n\n${"é".repeat(40_000)}\n\n${trailers}\n`);
    expect(Buffer.byteLength(cut)).toBeLessThanOrEqual(32 * 1024);
    expect(cut).toStartWith("Fixes ENG-8\n\n");
    expect(cut).toEndWith(`\n… message truncated by Paws\n\n${trailers}\n`);
    expect(cut.match(/Paws-Session:/g)).toHaveLength(1);
    const short = `Done\n\n${trailers}\n`;
    expect(capCommitMessage(short)).toBe(short);
  });

  test("work with no issue squashes with no closing line", async () => {
    const repo = await oneClone();
    try {
      await commitFile(repo.work, "file.txt", "one\n");
      let message = "";
      const client = mergingClient(repo.bare, [], (req) => {
        message = (req.body as { commit_message: string }).commit_message;
        return { status: 200, body: { merged: true, sha: "merged" } };
      });
      const result = await squashPull(
        { ...lane(repo, client, 8), issue: "PAWS-8", closes: false },
        { head: await revParse(repo.work, "HEAD"), base: await remoteBranch(repo.bare, "main") },
        "accepted",
      );
      expect(result.merged).toBe(true);
      expect(message).toBe("accepted\n");
    } finally {
      await repo.cleanup();
    }
  });

  test("a stop before the squash merges nothing", async () => {
    const repo = await oneClone();
    try {
      await commitFile(repo.work, "file.txt", "one\n");
      let merges = 0;
      const client = mergingClient(repo.bare, [], () => {
        merges += 1;
        return null;
      });
      const result = await squashPull(
        { ...lane(repo, client, 8), isCancelled: async () => true },
        { head: await revParse(repo.work, "HEAD"), base: await remoteBranch(repo.bare, "main") },
        "accepted",
      );
      expect(result).toMatchObject({
        merged: false,
        outcome: "blocked",
        message: "merge cancelled",
      });
      expect(merges).toBe(0);
    } finally {
      await repo.cleanup();
    }
  });

  test("Paws-controlled squash preserves both human trailers without claiming GitHub committer control", async () => {
    const repo = await oneClone();
    try {
      await commitFile(repo.work, "candidate.txt", "candidate\n");
      const client = mergingClient(repo.bare, []);
      await pushBranch({
        expected: null,
        ...creds(client),
        worktree: repo.work,
        issue: "ENG-8",
        remoteUrl: repo.bare,
      });
      let message = "";
      const result = await squashPull(
        {
          ...lane(
            repo,
            {
              async request(request) {
                if (request.path.endsWith("/merge"))
                  message = (request.body as { commit_message: string }).commit_message;
                return client.request(request);
              },
            },
            8,
          ),
          commitMessage:
            "accepted\n\nCo-authored-by: Lead <7+lead@users.noreply.github.com>\nCo-authored-by: Steerer <8+steerer@users.noreply.github.com>\n",
        },
        { head: await revParse(repo.work, "HEAD"), base: await remoteBranch(repo.bare, "main") },
        "accepted",
      );
      expect(result.merged).toBe(true);
      expect(message).toContain("Co-authored-by: Lead <7+lead@users.noreply.github.com>");
      expect(message).toContain("Co-authored-by: Steerer <8+steerer@users.noreply.github.com>");
      const actual = await exec("git", [
        "--git-dir",
        repo.bare,
        "show",
        "-s",
        "--format=%B",
        "main",
      ]);
      expect(actual.stdout).toContain("Co-authored-by: Lead");
      expect(actual.stdout).toContain("Co-authored-by: Steerer");
    } finally {
      await repo.cleanup();
    }
  });

  test("merges two items in order: the second is rebased onto the new main before it can merge", async () => {
    const repo = await twoClones();
    try {
      const tokens: string[] = [];
      const client = mergingClient(repo.bare, tokens);
      const lines = Array.from({ length: 20 }, (_, index) => `line-${index + 1}`);
      await commitFile(
        repo.wtA,
        "file.txt",
        ["line-1-from-a", ...lines.slice(1)].join("\n") + "\n",
      );
      await pushBranch({
        expected: null,
        ...creds(client),
        worktree: repo.wtA,
        issue: "ENG-1",
        remoteUrl: repo.bare,
      });
      const a = { ...lane({ ...repo, work: repo.wtA }, client, 1), issue: "ENG-1" };
      const factsA = await readPullFacts(a);
      expect(factsA).toMatchObject({ kind: "facts", containsMain: true });
      const headA = await revParse(repo.wtA, "HEAD");
      expect(
        (
          await squashPull(
            a,
            { head: headA, base: await remoteBranch(repo.bare, "main") },
            "Closeout: accepted",
          )
        ).merged,
      ).toBe(true);

      const changedTail = [...lines];
      changedTail[19] = "line-20-from-b";
      await commitFile(repo.wtB, "file.txt", `${changedTail.join("\n")}\n`);
      await pushBranch({
        expected: null,
        ...creds(client),
        worktree: repo.wtB,
        issue: "ENG-2",
        remoteUrl: repo.bare,
      });
      const b = {
        ...lane({ ...repo, work: repo.wtB }, client, 2),
        issue: "ENG-2",
        onCredential: (purpose: "push" | "merge", token: string) =>
          tokens.push(`${purpose}:${token}`),
      };
      const stale = await readPullFacts(b);
      expect(stale).toMatchObject({ kind: "facts", containsMain: false });
      const rebased = await rebaseOntoMain(b);
      expect(rebased.rebased).toBe(true);
      if (!rebased.rebased) return;
      expect(rebased.head).toBe(await revParse(repo.wtB, "HEAD"));
      expect(await remoteBranch(repo.bare, "paws/ENG-2")).toBe(rebased.head);
      const fresh = await readPullFacts(b);
      expect(fresh).toMatchObject({ kind: "facts", head: rebased.head, containsMain: true });
      expect((await squashPull(b, rebased, "Closeout: accepted")).merged).toBe(true);
      const main = await showMain(repo.bare, "file.txt");
      expect(main.startsWith("line-1-from-a\n")).toBe(true);
      expect(main.endsWith("line-20-from-b\n")).toBe(true);
      expect(tokens.some((entry) => entry.startsWith("push:"))).toBe(true);
    } finally {
      await repo.cleanup();
    }
  });
});

describe("reading the facts over a slow connection", () => {
  test("a fetch that times out twice and then succeeds still reads the facts", async () => {
    const repo = await oneClone();
    try {
      await commitFile(repo.work, "file.txt", "candidate\n");
      let fetches = 0;
      const sleeps: number[] = [];
      const result = await readPullFacts({
        ...lane(repo, mergingClient(repo.bare, []), 8),
        sleep: async (ms) => {
          sleeps.push(ms);
        },
        gitExec: networkExec(repo.bare, async (command, args) => {
          if (command !== "fetch") return;
          fetches += 1;
          if (fetches <= 2) throw new GitCommandError(args, timedOut);
        }),
      });
      expect(result).toMatchObject({ kind: "facts", containsMain: true });
      expect(sleeps.slice(0, 2)).toEqual([5_000, 20_000]);
    } finally {
      await repo.cleanup();
    }
  });

  test("a fetch that keeps timing out throws a transient error for the job to retry", async () => {
    const repo = await oneClone();
    try {
      await commitFile(repo.work, "file.txt", "candidate\n");
      let fetches = 0;
      const merging = readPullFacts({
        ...lane(repo, mergingClient(repo.bare, []), 8),
        sleep: async () => {},
        gitExec: networkExec(repo.bare, async (command, args) => {
          if (command !== "fetch") return;
          fetches += 1;
          throw new GitCommandError(args, timedOut);
        }),
      });
      const error = await merging.then(
        () => null,
        (failure: unknown) => failure,
      );
      expect(fetches).toBe(3);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain("fetch failed: fatal: unable to access");
      expect(((error as Error).cause as Error).name).toBe("GitTransportError");
    } finally {
      await repo.cleanup();
    }
  });
});

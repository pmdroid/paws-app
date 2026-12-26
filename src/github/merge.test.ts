import { describe, expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { squashCommitMessage, branchForIssue, fixesLine, pullRequestBody } from "./branch";
import {
  PushOutageError,
  isPushOutage,
  pushOutageCause,
  GitCommandError,
  type GitExec,
} from "../git";
import { rebaseOntoMain } from "./merge";
import {
  cloneOf,
  PRIVATE_KEY,
  commitFile,
  exec,
  lane,
  mergingClient,
  networkExec,
  oneClone,
  remoteBranch,
  revParse,
  tokenBody,
  tokenClient,
} from "../../test/merge/repositories";
import { openPullRequest, publishAccepted, pushBranch } from "./pulls";
import { pushDenial } from "./push";
import { NothingToPublishError, type GitHubClient } from "./types";

describe("pull requests", () => {
  test("branch names and the Fixes line keep the issue key", () => {
    expect(branchForIssue("ENG-123")).toBe("paws/ENG-123");
    expect(fixesLine("ENG-123")).toBe("Fixes ENG-123");
    for (const key of ["ENG-123/../main", "a..b", "unsafe.lock", "bad.", "key\nmore", "-option"])
      expect(() => branchForIssue(key)).toThrow();
    expect(squashCommitMessage("42.tools_v2", "Ok", "Closes acme/web#412")).toBe(
      "Closes acme/web#412\n\nOk\n",
    );
    expect(() => pullRequestBody("web-412", "", "Closes web-412\nCloses web-413")).toThrow();
  });

  test("a pull request body for work with no issue has no closing line", () => {
    expect(pullRequestBody("ENG-1", "Closeout: accepted")).toBe(
      "Fixes ENG-1\n\nCloseout: accepted\n",
    );
    expect(pullRequestBody("PAWS-1", "Closeout: accepted", false)).toBe("Closeout: accepted\n");
    expect(pullRequestBody("PAWS-1", "", false)).toBe("");
  });

  test("push uses a one-shot helper and does not put the token on the command line", async () => {
    const calls: Array<{ args: string[]; env: NodeJS.ProcessEnv }> = [];
    const gitExec: GitExec = async (args, options) => {
      calls.push({ args, env: options.env });
      if (args.includes("rev-parse")) return { stdout: `${"a".repeat(40)}\n`, stderr: "" };
      return { stdout: "", stderr: "" };
    };
    let minted = 0;
    const client = tokenClient(() => {
      minted += 1;
      return `ghs_push_${minted}`;
    });
    const result = await pushBranch({
      expected: null,
      worktree: "/tmp/does-not-matter",
      issue: "ENG-123",
      owner: "pmdroid",
      repo: "paws-demo",
      appId: "1",
      installationId: "2",
      privateKeyPem: PRIVATE_KEY,
      client,
      remoteUrl: "https://github.com/pmdroid/paws-demo.git",
      gitExec,
    });
    expect(result.branch).toBe("paws/ENG-123");
    const push = calls.find((call) => call.args.includes("push"));
    expect(push).toBeDefined();
    const rendered = push?.args.join(" ") ?? "";
    expect(rendered).toContain("credential.helper=");
    expect(rendered).toContain("HEAD:refs/heads/paws/ENG-123");
    expect(rendered).not.toContain("ghs_push_1");
    expect(push?.env.PAWS_GITHUB_TOKEN).toBe("ghs_push_1");
    expect(push?.env.GITHUB_TOKEN).toBeUndefined();
    expect(push?.env.GH_TOKEN).toBeUndefined();
  });

  test("opens a pull request whose body starts with Fixes ENG-123", async () => {
    const bodies: unknown[] = [];
    const client: GitHubClient = {
      async request(req) {
        if (req.path.endsWith("/access_tokens")) {
          return { status: 201, body: tokenBody(`ghs_${bodies.length + 1}`) };
        }
        bodies.push(req.body);
        return {
          status: 201,
          body: {
            number: 4,
            html_url: "https://github.com/pmdroid/paws-demo/pull/4",
            body: (req.body as { body: string }).body,
          },
        };
      },
    };
    const pull = await openPullRequest({
      issue: "ENG-123",
      owner: "pmdroid",
      repo: "paws-demo",
      title: "Add CSV export",
      evidence: "Closeout: accepted\n- typecheck (command): passed — exited 0",
      appId: "1",
      installationId: "2",
      privateKeyPem: PRIVATE_KEY,
      client,
    });
    expect(pull.number).toBe(4);
    const body = (bodies[0] as { body: string; head: string }).body;
    expect(body.split("\n")[0]).toBe("Fixes ENG-123");
    expect(body).toContain("typecheck");
    expect((bodies[0] as { head: string }).head).toBe("paws/ENG-123");
  });

  test("requests a review from the delegating member on a new pull request", async () => {
    const requests: { method: string; path: string; body: unknown }[] = [];
    const client: GitHubClient = {
      async request(req) {
        if (req.path.endsWith("/access_tokens")) return { status: 201, body: tokenBody("ghs_1") };
        requests.push({ method: req.method, path: req.path, body: req.body });
        if (req.path.endsWith("/requested_reviewers")) return { status: 422, body: {} };
        return {
          status: 201,
          body: { number: 4, html_url: "https://github.com/pmdroid/paws-demo/pull/4" },
        };
      },
    };
    const pull = await openPullRequest({
      issue: "ENG-123",
      owner: "pmdroid",
      repo: "paws-demo",
      evidence: "Closeout: accepted",
      reviewer: "octocat",
      appId: "1",
      installationId: "2",
      privateKeyPem: PRIVATE_KEY,
      client,
    });
    expect(pull.number).toBe(4);
    expect(requests.at(-1)).toEqual({
      method: "POST",
      path: "/repos/pmdroid/paws-demo/pulls/4/requested_reviewers",
      body: { reviewers: ["octocat"] },
    });
  });

  test("keeps the new pull request when its review request fails", async () => {
    const paths: string[] = [];
    const client: GitHubClient = {
      async request(req) {
        if (req.path.endsWith("/access_tokens")) return { status: 201, body: tokenBody("ghs_1") };
        paths.push(req.path);
        if (req.path.endsWith("/requested_reviewers")) throw new Error("connection reset");
        return {
          status: 201,
          body: { number: 4, html_url: "https://github.com/pmdroid/paws-demo/pull/4" },
        };
      },
    };
    const pull = await openPullRequest({
      issue: "ENG-123",
      owner: "pmdroid",
      repo: "paws-demo",
      evidence: "Closeout: accepted",
      reviewer: "octocat",
      appId: "1",
      installationId: "2",
      privateKeyPem: PRIVATE_KEY,
      client,
    });
    expect(pull.number).toBe(4);
    expect(paths.at(-1)).toBe("/repos/pmdroid/paws-demo/pulls/4/requested_reviewers");
  });

  test.each([
    [201, "octocat", undefined],
    [403, "steerer", { login: "steerer", status: 403 }],
  ] as const)(
    "creates with the member's token only, and with the App after a refusal (%i)",
    async (answer, reviewer, refused) => {
      const requests: { method: string; path: string; token: string }[] = [];
      const client: GitHubClient = {
        async request(req) {
          requests.push({ method: req.method, path: req.path, token: req.token });
          if (req.token === "ghu_member") return { status: answer, body: { number: 4 } };
          return { status: 201, body: { number: 4 } };
        },
      };
      const pull = await openPullRequest({
        issue: "ENG-123",
        owner: "pmdroid",
        repo: "paws-demo",
        evidence: "Closeout: accepted",
        reviewer,
        member: { login: "steerer", token: "ghu_member" },
        tokenProvider: { mode: "token", tokenFor: async () => "ghs_app" },
        client,
      });
      expect(pull.memberRefused).toEqual(refused);
      const pulls = "/repos/pmdroid/paws-demo/pulls";
      expect(requests).toEqual([
        { method: "POST", path: pulls, token: "ghu_member" },
        ...(refused ? [{ method: "POST", path: pulls, token: "ghs_app" }] : []),
        { method: "POST", path: `${pulls}/4/requested_reviewers`, token: "ghs_app" },
      ]);
    },
  );

  test("does not ask the member to review the pull request they opened", async () => {
    const paths: string[] = [];
    const client: GitHubClient = {
      async request(req) {
        paths.push(req.path);
        return { status: 201, body: { number: 4 } };
      },
    };
    await openPullRequest({
      issue: "ENG-123",
      owner: "pmdroid",
      repo: "paws-demo",
      evidence: "Closeout: accepted",
      reviewer: "Steerer",
      member: { login: "steerer", token: "ghu_member" },
      tokenProvider: { mode: "token", tokenFor: async () => "ghs_app" },
      client,
    });
    expect(paths).toEqual(["/repos/pmdroid/paws-demo/pulls"]);
  });

  test("puts the agent's description before the evidence and updates an existing pull request", async () => {
    const requests: { method: string; body: unknown }[] = [];
    const client: GitHubClient = {
      async request(req) {
        if (req.path.endsWith("/access_tokens")) return { status: 201, body: tokenBody("ghs_1") };
        requests.push({ method: req.method, body: req.body });
        if (req.method === "POST")
          return { status: 422, body: { message: "A pull request already exists" } };
        if (req.method === "GET") return { status: 200, body: [{ number: 9 }] };
        return { status: 200, body: { number: 9, body: (req.body as { body: string }).body } };
      },
    };
    await openPullRequest({
      issue: "ENG-123",
      owner: "pmdroid",
      repo: "paws-demo",
      title: "Export rows as CSV",
      description: "Adds exportRows.\n\nbun test: 3 pass",
      evidence: "Closeout: accepted",
      appId: "1",
      installationId: "2",
      privateKeyPem: PRIVATE_KEY,
      client,
    });
    expect(requests.at(-1)).toEqual({
      method: "PATCH",
      body: {
        title: "Export rows as CSV",
        body: "Fixes ENG-123\n\nAdds exportRows.\n\nbun test: 3 pass\n\nCloseout: accepted\n",
      },
    });
  });

  const refusedWith = (errors: unknown[]) => {
    const methods: string[] = [];
    const client: GitHubClient = {
      async request(req) {
        if (req.path.endsWith("/access_tokens")) return { status: 201, body: tokenBody("ghs_1") };
        methods.push(req.method);
        return { status: 422, body: { message: "Validation Failed", errors } };
      },
    };
    const opened = openPullRequest({
      issue: "ENG-123",
      owner: "pmdroid",
      repo: "paws-demo",
      evidence: "Closeout: accepted",
      appId: "1",
      installationId: "2",
      privateKeyPem: PRIVATE_KEY,
      client,
    });
    return { opened, methods };
  };

  test("tells a branch with no commits ahead of main apart from an existing pull request", async () => {
    const message = `No commits between main and ${branchForIssue("ENG-123")}`;
    const { opened, methods } = refusedWith([{ resource: "PullRequest", code: "custom", message }]);
    const error = await opened.catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(NothingToPublishError);
    expect(error).toMatchObject({ branch: branchForIssue("ENG-123"), reason: message });
    expect(methods).toEqual(["POST"]);
  });

  test("fails another 422 with GitHub's message", async () => {
    const { opened, methods } = refusedWith([
      { resource: "PullRequest", code: "invalid", field: "base", message: "base is invalid" },
    ]);
    await expect(opened).rejects.toThrow("opening the pull request failed: base is invalid");
    expect(methods).toEqual(["POST"]);
  });

  test("does not open a pull request when Closeout did not accept", async () => {
    let calls = 0;
    const client: GitHubClient = {
      async request() {
        calls += 1;
        return { status: 500, body: {} };
      },
    };
    const result = await publishAccepted({
      expected: null,
      accepted: false,
      evidence: "Closeout: exhausted",
      worktree: "/tmp/none",
      issue: "ENG-123",
      owner: "pmdroid",
      repo: "paws-demo",
      appId: "1",
      installationId: "2",
      privateKeyPem: PRIVATE_KEY,
      client,
    });
    expect(result.published).toBe(false);
    expect(calls).toBe(0);
  });
});
describe("merge lane: rebase", () => {
  test("aborts a rebase conflict and reports its files", async () => {
    const repo = await oneClone();
    const other = await cloneOf(repo.bare);
    try {
      await commitFile(repo.work, "file.txt", "from-item\n");
      await commitFile(other, "file.txt", "from-main\n");
      await exec("git", ["-C", other, "push", "origin", "HEAD:main"]);
      const result = await rebaseOntoMain(lane(repo, mergingClient(repo.bare, []), 7));
      expect(result).toMatchObject({
        rebased: false,
        result: { outcome: "conflict", conflictFiles: ["file.txt"] },
      });
      const status = (await exec("git", ["-C", repo.work, "status"])).stdout;
      expect(status).not.toContain("rebase in progress");
    } finally {
      await repo.cleanup();
      await rm(other, { recursive: true, force: true });
    }
  });
});

describe("Git transport failures and rejected pushes", () => {
  test("a rejected push reports Git's reason without the token", async () => {
    const repo = await oneClone();
    try {
      await commitFile(repo.work, "file.txt", "candidate\n");
      await exec("git", ["-C", repo.work, "push", "origin", "HEAD:refs/heads/paws/ENG-8"]);
      const result = await rebaseOntoMain({
        ...lane(repo, mergingClient(repo.bare, []), 8),
        sleep: async () => {},
        gitExec: networkExec(repo.bare, async (command, args) => {
          if (command !== "push") return;
          throw new GitCommandError(
            args,
            "remote: error: GH006: Protected branch update failed for refs/heads/paws/ENG-8.\nerror: failed to push some refs to 'https://x-access-token:ghs_abcdefghijklmnopqrstuvwxyz@github.com/pmdroid/paws-demo.git'\n",
          );
        }),
      });
      expect(result.rebased).toBe(false);
      if (result.rebased) return;
      expect(result.result.outcome).toBe("push_rejected");
      expect(result.result.message).toContain(
        "push rejected: remote: error: GH006: Protected branch",
      );
      expect(result.result.message).not.toContain("ghs_abcdefghijklmnopqrstuvwxyz");
    } finally {
      await repo.cleanup();
    }
  });

  test("a push GitHub denies to the App is a push outage that keeps the head it rebased from", async () => {
    const repo = await oneClone();
    const other = await cloneOf(repo.bare);
    try {
      await commitFile(repo.work, "file.txt", "candidate\n");
      await exec("git", ["-C", repo.work, "push", "origin", "HEAD:refs/heads/paws/ENG-8"]);
      await commitFile(other, "other.txt", "main moved\n");
      await exec("git", ["-C", other, "push", "origin", "HEAD:main"]);
      const accepted = await revParse(repo.work, "HEAD");
      const denied =
        "remote: Permission to pmdroid/paws-demo.git denied to paws-helper[bot].\nfatal: unable to access 'https://x-access-token:ghs_abcdefghijklmnopqrstuvwxyz@github.com/pmdroid/paws-demo.git/': The requested URL returned error: 403\n";
      const error = await rebaseOntoMain({
        ...lane(repo, mergingClient(repo.bare, []), 8),
        sleep: async () => {},
        gitExec: networkExec(repo.bare, async (command, args) => {
          if (command === "push") throw new GitCommandError(args, denied);
        }),
      }).then(
        () => null,
        (failure: unknown) => failure,
      );
      const outage = pushOutageCause(error);
      expect(outage).toBeInstanceOf(PushOutageError);
      expect(error instanceof Error ? error.message : "").toBe(
        'push rejected: GitHub denied the GitHub App push token for pmdroid/paws-demo (installation 22) acting as paws-helper[bot] with HTTP 403: it lacks "contents: write" on pmdroid/paws-demo',
      );
      expect(outage?.held).toBe(false);
      expect(await revParse(repo.work, "HEAD")).toBe(accepted);
    } finally {
      await repo.cleanup();
      await rm(other, { recursive: true, force: true });
    }
  });

  test("a push refused for the workflows permission is still a rejected push", async () => {
    const repo = await oneClone();
    try {
      await commitFile(repo.work, "file.txt", "candidate\n");
      await exec("git", ["-C", repo.work, "push", "origin", "HEAD:refs/heads/paws/ENG-8"]);
      const result = await rebaseOntoMain({
        ...lane(repo, mergingClient(repo.bare, []), 8),
        sleep: async () => {},
        gitExec: networkExec(repo.bare, async (command, args) => {
          if (command !== "push") return;
          throw new GitCommandError(
            args,
            "To https://github.com/pmdroid/paws-demo.git\n ! [remote rejected] HEAD -> paws/ENG-8 (refusing to allow a GitHub App to create or update workflow `.github/workflows/ci.yml` without `workflows` permission)\nerror: failed to push some refs\n",
          );
        }),
      });
      expect(result).toMatchObject({ rebased: false, result: { outcome: "push_rejected" } });
      if (result.rebased) return;
      expect(result.result.message).toBe(
        'push rejected: GitHub denied the GitHub App push token for pmdroid/paws-demo (installation 22): it lacks the "workflows" permission needed to push a change to .github/workflows/ci.yml',
      );
    } finally {
      await repo.cleanup();
    }
  });

  test("pushDenial tells a missing permission from a token for another repository", () => {
    const token = { owner: "pmdroid", repo: "paws-demo", installationId: "22" };
    expect(
      pushDenial(
        "remote: Permission to pmdroid/other.git denied to paws-helper[bot].\nfatal: unable to access 'https://github.com/pmdroid/other.git/': The requested URL returned error: 403\n",
        token,
      ),
    ).toBe(
      "GitHub denied the GitHub App push token for pmdroid/paws-demo (installation 22) acting as paws-helper[bot] with HTTP 403: the token is scoped to pmdroid/paws-demo, not pmdroid/other",
    );
    expect(
      pushDenial(
        " ! [remote rejected] HEAD -> paws/ENG-8 (refusing to allow a GitHub App to create or update workflow `.github/workflows/ci.yml` without `workflows` permission)\n",
        token,
      ),
    ).toBe(
      'GitHub denied the GitHub App push token for pmdroid/paws-demo (installation 22): it lacks the "workflows" permission needed to push a change to .github/workflows/ci.yml',
    );
    expect(
      pushDenial("fatal: The requested URL returned error: 403\n", { owner: "o", repo: "r" }),
    ).toBe(
      'GitHub denied the GitHub App push token for o/r with HTTP 403: it lacks "contents: write" on o/r',
    );
    expect(pushDenial("remote: error: GH006: Protected branch update failed\n", token)).toBeNull();
  });

  test("a push refused before Git ran reports that reason", async () => {
    const repo = await oneClone();
    try {
      await commitFile(repo.work, "file.txt", "candidate\n");
      await exec("git", ["-C", repo.work, "push", "origin", "HEAD:refs/heads/paws/ENG-8"]);
      const result = await rebaseOntoMain({
        ...lane(repo, mergingClient(repo.bare, []), 8),
        sleep: async () => {},
        gitExec: networkExec(repo.bare, async (command) => {
          if (command === "push") throw new Error("The Linear publication was superseded.");
        }),
      });
      expect(result).toMatchObject({
        rebased: false,
        result: {
          outcome: "push_rejected",
          message: "push rejected: The Linear publication was superseded.",
        },
      });
    } finally {
      await repo.cleanup();
    }
  });

  test("a branch moved by someone else is not overwritten and reads as a moved head", async () => {
    const repo = await oneClone();
    const other = await cloneOf(repo.bare);
    try {
      await commitFile(repo.work, "file.txt", "candidate\n");
      await exec("git", ["-C", repo.work, "push", "origin", "HEAD:refs/heads/paws/ENG-8"]);
      await exec("git", ["-C", other, "fetch", "origin", "paws/ENG-8"]);
      await exec("git", ["-C", other, "checkout", "-B", "theirs", "FETCH_HEAD"]);
      await commitFile(other, "theirs.txt", "theirs\n");
      const theirs = await revParse(other, "HEAD");
      let pushes = 0;
      const result = await rebaseOntoMain({
        ...lane(repo, mergingClient(repo.bare, []), 8),
        sleep: async () => {},
        gitExec: networkExec(repo.bare, async (command) => {
          if (command !== "push") return;
          pushes += 1;
          await exec("git", ["-C", other, "push", "origin", "HEAD:refs/heads/paws/ENG-8"]);
        }),
      });
      expect(pushes).toBe(1);
      expect(result).toMatchObject({ rebased: false, result: { outcome: "sha_moved" } });
      expect(await remoteBranch(repo.bare, "paws/ENG-8")).toBe(theirs);
    } finally {
      await rm(other, { recursive: true, force: true });
      await repo.cleanup();
    }
  });
});

describe("isPushOutage", () => {
  test.each([
    [
      "remote: Permission to pmdroid/paws-app.git denied to paws-helper[bot].\nfatal: unable to access 'https://github.com/pmdroid/paws-app.git/': The requested URL returned error: 403",
      true,
    ],
    [
      "fatal: unable to access 'https://github.com/o/r.git/': The requested URL returned error: 403",
      true,
    ],
    ["remote: Permission to o/r.git denied to paws-helper[bot].", true],
    [
      " ! [remote rejected] HEAD -> paws/x (refusing to allow a GitHub App to create or update workflow `.github/workflows/ci.yml` without `workflows` permission)",
      false,
    ],
    ["remote: error: GH006: Protected branch update failed for refs/heads/main.", false],
    ["remote: error: GH013: Repository rule violations found for refs/heads/paws/x.", false],
    [
      "fatal: unable to access 'https://github.com/o/r.git/': The requested URL returned error: 502",
      false,
    ],
    [
      "remote: Repository not found.\nfatal: repository 'https://github.com/o/r.git/' not found",
      false,
    ],
  ])("%s is a push outage: %p", (stderr, outage) => {
    expect(isPushOutage(stderr)).toBe(outage);
  });
});

import { expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { git, gitTempDirectory } from "../../git";
import { hostedPolicy } from "./policy";

test("hosted policy proposals need current access, create one review branch and leave main unchanged", async () => {
  const cwd = await gitTempDirectory("paws-policy-test-");
  try {
    await git(cwd, ["init", "--quiet", "--template=", "--initial-branch=main"]);
    await git(cwd, [
      "-c",
      "user.email=test@example.org",
      "-c",
      "user.name=Test",
      "-c",
      "core.hooksPath=/dev/null",
      "commit",
      "--allow-empty",
      "-qm",
      "base",
    ]);
    await git(cwd, [
      "-c",
      "user.email=test@example.org",
      "-c",
      "user.name=Test",
      "-c",
      "core.hooksPath=/dev/null",
      "commit",
      "--allow-empty",
      "-qm",
      "next",
    ]);
    const head = await git(cwd, ["rev-parse", "HEAD"]);
    const repository = "owner/repo";
    const proposal = {
      head,
      implementer: { agent: "writer", model: null },
      reviewer: { agent: "reviewer", model: null },
      command: ["bun", "test"],
    };
    const opened = new Set<string>();
    let readOnly = false;
    const host: Parameters<typeof hostedPolicy>[1] = {
      repositories: async () => ({
        state: "ready",
        value: [{ id: repository, defaultBranch: "main", private: true }],
      }),
      gitAccess: async (_, mode) =>
        readOnly && mode === "write"
          ? { state: "refused", message: "read only" }
          : { state: "ready", value: { url: cwd, signIn: null } },
      files: { resolve: async () => ({ state: "ready", value: { commit: head } }) },
      changes: {
        open: async ({ branch, expectedHead, base, title, body }) => {
          expect(await git(cwd, ["rev-parse", branch])).toBe(expectedHead);
          const found = opened.has(branch);
          opened.add(branch);
          return {
            outcome: found ? "found" : "opened",
            change: {
              ref: { repository, number: 1 },
              title,
              body,
              url: "https://example.test/changes/1",
              head: { branch, commit: expectedHead },
              base: { branch: base, commit: head },
              author: null,
              createdAt: 0,
              mergeCommit: null,
              state: "open",
            },
          };
        },
      },
    };
    const inspect = (approval?: string, allowed = true, generation = 1) =>
      hostedPolicy(
        { repository, proposal, approval },
        host,
        ["boat"],
        generation,
        async () => allowed,
        AbortSignal.timeout(10000),
      );
    readOnly = true;
    const read = await inspect();
    expect(read.preview?.approval).toBeUndefined();
    expect(read.preview?.patch).toContain(".agents/paws.yaml");
    expect(read.preview?.patch).toContain("+vm:\n+  providers: [boat]\n");
    readOnly = false;
    const initial = await inspect();
    const key = initial.preview?.approval;
    if (!key) throw new Error("Missing approval");
    expect(opened.size).toBe(0);
    expect((await inspect(key, false)).error).toBeTruthy();
    readOnly = true;
    expect((await inspect(key)).error).toBeTruthy();
    readOnly = false;
    expect((await inspect(key, true, 2)).error).toBeTruthy();
    expect(opened.size).toBe(0);
    for (let n = 0; n < 2; n++)
      expect(await inspect(key)).toMatchObject({
        preview: { proposalUrl: "https://example.test/changes/1" },
      });
    expect(opened.size).toBe(1);
    expect(await git(cwd, ["rev-parse", "main"])).toBe(head);
    expect(await git(cwd, ["status", "--porcelain"])).toBe("");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

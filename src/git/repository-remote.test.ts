import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setJournalSink } from "../journal";
import { defaultGitExec, withCredential } from "./git";
import { remoteRefSha } from "./remote-ref";
import { GitCommandError, type GitExec } from "./types";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "paws-repository-remote-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function git(...args: string[]): string {
  const identity = ["-c", "user.name=F", "-c", "user.email=f@x.invalid"];
  const env = { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: "1" };
  const run = Bun.spawnSync(["git", ...identity, ...args], { cwd: root, env });
  if (run.exitCode !== 0) throw new Error(run.stderr.toString());
  return run.stdout.toString().trim();
}

test("a remote ref is read by its whole name, without a sign-in", async () => {
  git("init", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "one");
  const sha = git("rev-parse", "HEAD");
  git("update-ref", "refs/heads/other/refs/heads/item", sha);
  const read = (ref: string) => remoteRefSha({ url: root, ref, cwd: root, token: null });
  expect(await read("refs/heads/item")).toBeNull();
  expect(await read("refs/heads/main")).toBe(sha);
});

test("the credential helper answers with the given user name, or with none at all", async () => {
  const answer = async (token: string | null, username?: string) => {
    let filled = "";
    const seen: string[][] = [];
    const gitExec: GitExec = async (args, options) => {
      if (!args.includes("ls-remote")) return defaultGitExec()(args, options);
      seen.push(args);
      const helper = args.findLast((arg) => arg.startsWith("credential.helper="))!.slice(18);
      if (helper)
        filled = Bun.spawnSync([helper, "get"], { env: { ...options.env } }).stdout.toString();
      return { stdout: "", stderr: "" };
    };
    const url = "https://git.example.invalid/acme/widgets.git";
    await remoteRefSha({ url, ref: "refs/heads/x", cwd: root, token, username, gitExec });
    return { filled, helpers: seen[0]!.filter((arg) => arg.startsWith("credential.helper=")) };
  };
  expect((await answer("t0ken")).filled).toContain("username=x-access-token\n");
  expect((await answer("t0ken", "deploy-bot")).filled).toContain("username=deploy-bot\n");
  expect(await answer(null)).toEqual({ filled: "", helpers: ["credential.helper="] });
  await expect(answer("t0ken", "x'; id #")).rejects.toThrow("unsafe Git username");
});

test("a token never shows in an error, its cause or the log", async () => {
  const token = "plain-secret-7";
  const lines: string[] = [];
  const restore = setJournalSink((line) => lines.push(line));
  const errors: unknown[] = [];
  try {
    for (const stderr of ["fatal: denied", "fatal: Connection reset by peer"]) {
      const gitExec: GitExec = async (args) => {
        if (!args.includes("push")) return { stdout: "", stderr: "" };
        throw new GitCommandError(args, `${stderr} ${token}\n ! [remote rejected] ${token}`);
      };
      const push = ["push", "https://git.example.invalid/a/b.git", "HEAD:refs/heads/x"];
      await withCredential(
        token,
        gitExec,
        (helper) => helper.exec(push, { cwd: root, env: helper.env }),
        { sleep: async () => {} },
      ).catch((error: unknown) => errors.push(error));
    }
  } finally {
    restore();
  }
  expect(errors).toHaveLength(2);
  for (const error of errors) expect(Bun.inspect(error, { depth: 10 })).toContain("[redacted]");
  expect(`${Bun.inspect(errors, { depth: 10 })}\n${lines.join("\n")}`).not.toContain(token);
});

import { afterAll, afterEach, expect, test } from "bun:test";
import { $ } from "bun";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { gitHub } from "../packages/plugin-github/src";
import { codeHostEngineOf } from "../src/code-host";
import {
  BranchMovedError,
  GitCommandError,
  GitHubHttpError,
  GitHubNetworkError,
  PushOutageError,
  useGitTempDirectory,
} from "../src/git";
import { journalCaught, setJournalSink } from "../src/journal";
import { defaultRecorder, githubCaller } from "../src/metrics";
import { packagedPlugin } from "./packaged-plugin";

const realFetch = globalThis.fetch;
const root = mkdtempSync(join(tmpdir(), "paws-github-package-"));
afterEach(() => {
  globalThis.fetch = realFetch;
});
afterAll(() => {
  useGitTempDirectory(null);
  rmSync(root, { recursive: true, force: true });
});

const app = {
  appId: "1",
  clientId: "client",
  installationId: "2",
  privateKeyPem: generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  }).privateKey,
};
const widgets = { owner: "acme", repo: "widgets", remoteUrl: join(root, "remote.git") };

async function installed() {
  const { default: create } = await packagedPlugin("github");
  return (create as () => { engine: typeof gitHub })().engine;
}

function gitHubAnswers(answer: () => Response) {
  const minted = (init?: RequestInit) => ({
    token: "ghs_example",
    expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    repository_selection: "selected",
    repositories: [{ name: "widgets", full_name: "acme/widgets" }],
    permissions: JSON.parse(String(init?.body)).permissions,
  });
  globalThis.fetch = (async (url, init) =>
    String(url).endsWith("/access_tokens")
      ? Response.json(minted(init), { status: 201 })
      : answer()) as typeof fetch;
}

async function repository() {
  const worktree = join(root, "work");
  mkdirSync(worktree);
  const git = new $.Shell().cwd(worktree).env({
    ...process.env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "Ada",
    GIT_AUTHOR_EMAIL: "ada@example.com",
    GIT_COMMITTER_NAME: "Ada",
    GIT_COMMITTER_EMAIL: "ada@example.com",
  });
  await git`git init -q --bare ${widgets.remoteUrl} && git init -q -b main`;
  await git`git commit -q --allow-empty -m first && git push -q ${widgets.remoteUrl} main main:paws/one`;
  return { worktree, head: (await git`git rev-parse HEAD`.text()).trim() };
}

test("Paws knows the errors of the installed package and counts its calls and catches", async () => {
  const gitHubPackage = await installed();
  const connection = gitHubPackage.connect(async () => app);
  const signal = new AbortController().signal;
  const readCommit = () => connection.commits(widgets).commit("a".repeat(40), signal);
  defaultRecorder.drain(Number.MAX_SAFE_INTEGER);

  gitHubAnswers(() => Response.json({ message: "Server Error" }, { status: 500 }));
  const refused = await githubCaller("package-test", readCommit).catch((error) => error);
  expect(refused).toBeInstanceOf(GitHubHttpError);
  expect(refused).not.toBeInstanceOf(GitHubNetworkError);
  const callers = defaultRecorder.drain(Number.MAX_SAFE_INTEGER).map(({ labels }) => labels);
  expect(JSON.stringify(callers)).toContain("package-test");

  const lines: string[] = [];
  const restore = setJournalSink((line) => lines.push(line));
  try {
    const broken = gitHubPackage.connect(async () => {
      throw new Error("no app is connected");
    });
    expect(await broken.installationForRepository("acme/widgets")).toBeNull();
    journalCaught(new Error("said by Paws"), "test", null);
  } finally {
    restore();
  }
  expect(lines).toHaveLength(2);
  expect(lines[0]).toContain("no app is connected");
});

test("the installed package runs Git that can be cancelled, in the folder that Paws gives it", async () => {
  const { worktree, head } = await repository();
  gitHubAnswers(() => Response.json({}, { status: 404 }));
  const calls = (await installed()).connect(async () => app).repository(widgets);
  const checkout = { worktree, issue: "ENG-1", branch: "paws/one", fromGitHub: false } as const;
  const lane = calls.mergeGit(checkout as never, 1, {});
  const heads = { head, base: head, rebased: "b".repeat(40) };
  expect(await lane.adopt(heads, new AbortController().signal)).toEqual({
    refused: `the branch is at ${head.slice(0, 7)}`,
  });

  useGitTempDirectory(join(root, "missing"));
  const stored = calls.mergeGit({ ...checkout, storedCandidate: true, ref: head } as never, 1, {});
  expect(String(await stored.rebase().catch((error) => error))).toContain(join(root, "missing"));
});

test("a class counts the errors of the package's copy, but not those of its own subclasses", () => {
  class Unnamed extends GitCommandError {}
  const outage = new PushOutageError(["push"], "timed out");
  expect(outage).toBeInstanceOf(GitCommandError);
  expect(outage).not.toBeInstanceOf(BranchMovedError);
  expect(outage).not.toBeInstanceOf(Unnamed);
  expect(new Unnamed(["push"], "")).toBeInstanceOf(Unnamed);
  expect(new Unnamed(["push"], "")).toBeInstanceOf(GitCommandError);
  expect({ constructor: GitCommandError }).not.toBeInstanceOf(GitCommandError);
});

test("Paws refuses a package that lacks a part or was made for another Paws", async () => {
  const { default: create } = (await packagedPlugin("github")) as { default: () => object };
  const plugin = create() as { engine: object; engineVersion: number };
  const engine = codeHostEngineOf(plugin);
  expect(engine).not.toBeNull();
  for (const part of Object.keys(engine!))
    expect(codeHostEngineOf({ ...plugin, engine: { ...engine, [part]: undefined } })).toBeNull();
  expect(codeHostEngineOf({ ...plugin, engineVersion: plugin.engineVersion + 1 })).toBeNull();
  expect(codeHostEngineOf({})).toBeNull();
});

test("Paws ships no GitHub delivery code of its own", async () => {
  const entrypoints = [join(import.meta.dir, "../src/index.ts")];
  const built = await Bun.build({ entrypoints, target: "bun" });
  const code = await built.outputs[0]!.text();
  const files = [...code.matchAll(/^\/\/ (packages\/plugin-github\/\S+)$/gm)].map(
    ([, file]) => file,
  );
  expect(files).toEqual(["packages/plugin-github/src/engine-version.ts"]);
});

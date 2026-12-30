import { afterAll, afterEach, expect, test } from "bun:test";
import { $ } from "bun";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isCodeHostError, PLUGIN_API_VERSION, type CodeHostParts } from "../src/plugins";
import { codeHostEngineOf, codeHostRuntime } from "../src/code-host";
import {
  BranchMovedError,
  GitCommandError,
  PushOutageError,
  useGitTempDirectory,
  usePublicationRepositories,
  gitEnv,
  defaultGitExec,
  type GitExec,
  withCredential,
} from "../src/git";
import { journalCaught, setJournalSink } from "../src/journal";
import { defaultRecorder, githubCaller } from "../src/metrics";
import { packagedPlugin } from "./packaged-plugin";

const realFetch = globalThis.fetch;
const root = mkdtempSync(join(tmpdir(), "paws-github-package-"));
afterEach(() => {
  globalThis.fetch = realFetch;
  useGitTempDirectory(null);
  usePublicationRepositories(null);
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
  return codeHostEngineOf((create as () => object)())!;
}

function gitHubAnswers(answer: () => Response, token = "ghs_example") {
  const minted = (init?: RequestInit) => ({
    token,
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

async function repository(remote = widgets.remoteUrl) {
  const worktree = mkdtempSync(join(root, "work-"));
  mkdirSync(worktree, { recursive: true });
  const git = new $.Shell().cwd(worktree).env({
    ...process.env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "Ada",
    GIT_AUTHOR_EMAIL: "ada@example.com",
    GIT_COMMITTER_NAME: "Ada",
    GIT_COMMITTER_EMAIL: "ada@example.com",
  });
  await git`git init -q --bare ${remote} && git init -q -b main`;
  await git`git commit -q --allow-empty -m first && git push -q ${remote} main main:paws/one`;
  return { worktree, head: (await git`git rev-parse HEAD`.text()).trim() };
}

test("Paws knows the errors of the installed package and counts its calls and catches", async () => {
  const gitHubPackage = await installed();
  const connection = gitHubPackage.connect({ resolve: async () => app, host: codeHostRuntime });
  const signal = new AbortController().signal;
  const readCommit = () => connection.commits(widgets).commit("a".repeat(40), signal);
  defaultRecorder.drain(Number.MAX_SAFE_INTEGER);

  gitHubAnswers(() => Response.json({ message: "Server Error" }, { status: 500 }));
  const refused = await githubCaller("package-test", readCommit).catch((error) => error);
  expect(isCodeHostError(refused)).toBe(true);
  expect(refused).toMatchObject({ code: "unavailable", status: 500 });
  const callers = defaultRecorder.drain(Number.MAX_SAFE_INTEGER).map(({ labels }) => labels);
  expect(JSON.stringify(callers)).toContain("package-test");

  const lines: string[] = [];
  const restore = setJournalSink((line) => lines.push(line));
  try {
    const broken = gitHubPackage.connect({
      host: codeHostRuntime,
      resolve: async () => {
        throw new Error("no app is connected");
      },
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
  const calls = (await installed())
    .connect({ resolve: async () => app, host: codeHostRuntime })
    .repository(widgets);
  const checkout = { worktree, issue: "ENG-1", branch: "paws/one", fromGitHub: false } as const;
  const run = { isCancelled: async () => false, sleep: async () => {} };
  const lane = calls.mergeGit(checkout, 1, run);
  const heads = { head, base: head, rebased: "b".repeat(40) };
  expect(await lane.adopt(heads, new AbortController().signal)).toEqual({
    refused: `the branch is at ${head.slice(0, 7)}`,
  });

  useGitTempDirectory(join(root, "missing"));
  const stored = calls.mergeGit({ ...checkout, storedCandidate: true, ref: head }, 1, run);
  expect(String(await stored.rebase().catch((error) => error))).toContain(join(root, "missing"));
});

test("local Git errors keep their class hierarchy", () => {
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
  const plugin = create() as { parts: CodeHostParts; definition: { apiVersion: number } };
  const engine = codeHostEngineOf(plugin);
  expect(engine).not.toBeNull();
  expect(engine?.webhookVersion).toBe(2);
  expect(engine).not.toHaveProperty("delivery");
  const legacy = {
    ...engine,
    webhookVersion: 1,
    delivery: () => {
      throw new Error("raw decoder ran");
    },
  };
  expect(codeHostEngineOf({ ...plugin, parts: legacy })).toBeNull();
  expect(codeHostEngineOf({ ...plugin, parts: { ...engine, webhookVersion: 3 } })).toBeNull();
  expect(codeHostEngineOf(plugin)).toBe(engine);
  for (const part of Object.keys(engine!))
    expect(codeHostEngineOf({ ...plugin, parts: { ...engine, [part]: undefined } })).toBeNull();
  expect(
    codeHostEngineOf({
      ...plugin,
      definition: { ...plugin.definition, apiVersion: PLUGIN_API_VERSION + 1 },
    }),
  ).toBeNull();
  expect(codeHostEngineOf({ definition: plugin.definition, engineVersion: 1, engine })).toBeNull();
  expect(codeHostEngineOf({})).toBeNull();
});

test("Paws ships no GitHub delivery code of its own", async () => {
  const entrypoints = [join(import.meta.dir, "../src/index.ts")];
  const built = await Bun.build({ entrypoints, target: "bun" });
  const code = await built.outputs[0]!.text();
  const files = [...code.matchAll(/^\/\/ (packages\/plugin-github\/\S+)$/gm)].map(
    ([, file]) => file,
  );
  expect(files).toEqual([]);
});

test("the installed plugin and Paws serialize pushes to one repository and preserve a foreign head", async () => {
  const local = join(root, "push.git");
  const { worktree, head } = await repository(local);
  const remoteUrl = "https://github.com/acme/widgets.git";
  const branch = "paws/two";
  gitHubAnswers(() => Response.json({ object: { sha: head } }));
  const calls = (await installed())
    .connect({ host: codeHostRuntime, resolve: async () => app })
    .repository({ ...widgets, remoteUrl });
  usePublicationRepositories(join(root, "publications"));
  const real = defaultGitExec();
  const order: string[] = [];
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const execute: GitExec = async (args, options) => {
    if (args.includes("push")) {
      const who = options.env.PAWS_GITHUB_TOKEN === "ghs_example" ? "plugin" : "Paws";
      order.push("start " + who);
      if (who === "plugin") {
        entered.resolve();
        await release.promise;
      }
      const result = await real(
        args.map((arg) => (arg === remoteUrl ? local : arg)),
        options,
      );
      order.push("end " + who);
      return result;
    }
    return real(
      args.map((arg) => (arg === remoteUrl ? local : arg)),
      options,
    );
  };
  const push = () =>
    calls.pushBranch({ worktree, branch, expected: null, issue: "ENG-2", gitExec: execute });
  const first = push();
  await Promise.race([
    entered.promise,
    first.then(() => {
      throw new Error("no push");
    }),
  ]);
  const started = Promise.withResolvers<void>();
  const second = withCredential("synthetic-paws", execute, async (helper) => {
    const result = helper.exec(
      [...helper.argsPrefix, "push", remoteUrl, `HEAD:refs/heads/${branch}`],
      { cwd: worktree, env: helper.env },
    );
    started.resolve();
    return result;
  });
  try {
    await Promise.race([started.promise, second]);
  } finally {
    release.resolve();
  }
  await Promise.all([first, second]);
  expect(order).toEqual(["start plugin", "end plugin", "start Paws", "end Paws"]);
  const other = (
    await real(["rev-parse", "refs/heads/" + branch], { cwd: local, env: gitEnv() })
  ).stdout.trim();
  expect(other).toBe(head);
  const moved = await calls
    .pushBranch({
      worktree,
      branch,
      expected: null,
      issue: "ENG-2",
      candidate: "a".repeat(40),
      gitExec: execute,
    })
    .catch((error: unknown) => error);
  expect(moved).toMatchObject({ code: "branch_moved", tip: head });
});

test("the installed package preserves the rate deadline and strips tokens from errors", async () => {
  const pkg = await installed();
  const now = Date.now();
  const reset = Math.ceil(now / 1000) + 120;
  gitHubAnswers(() =>
    Response.json(
      { message: "token ghs_example should stay hidden", echo: "ghp_otherToken" },
      {
        status: 403,
        headers: {
          "retry-after": "2",
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": String(reset),
        },
      },
    ),
  );
  const connection = pkg.connect({ host: codeHostRuntime, resolve: async () => app });
  const fault = await connection
    .commits(widgets)
    .commit("a".repeat(40), new AbortController().signal)
    .catch((error: unknown) => error);
  expect(isCodeHostError(fault)).toBe(true);
  expect(fault).toMatchObject({ code: "rate_limited", retryAtMs: reset * 1000, status: 403 });
  expect(String(fault) + JSON.stringify(fault)).not.toMatch(/ghs_example|ghp_otherToken/);
});

test.each([false, true])(
  "the installed plugin strips credentials from check logs and errors, redirect %s",
  async (redirect) => {
    const pkg = await installed();
    const marker = "private-synthetic-credential";
    const lines: string[] = [];
    const restore = setJournalSink((line) => lines.push(line));
    try {
      for (const status of [200, 503]) {
        let downloads = 0;
        gitHubAnswers(() => {
          if (redirect && downloads++ === 0) return Response.redirect("https://logs.example/job");
          return new Response(`build failed ${marker} ghp_otherToken`, { status });
        }, marker);
        const host = pkg
          .connect({ host: codeHostRuntime, resolve: async () => app })
          .host(widgets, "read");
        const result = await host.checkLogs!("acme/widgets", { runId: "1", jobId: "2" });
        expect(JSON.stringify(result)).not.toMatch(/private-synthetic-credential|ghp_otherToken/);
        if (status === 200)
          expect(result).toEqual({ state: "ready", value: "build failed [redacted] [redacted]" });
        else expect(result.state).toBe("unavailable");
      }
      expect(lines.join("\n")).not.toMatch(/private-synthetic-credential|ghp_otherToken/);
    } finally {
      restore();
    }
  },
);

test("repository probes preserve GitHub's reset time and keep failed credentials private", async () => {
  const pkg = await installed();
  const marker = "private-synthetic-credential";
  const reset = Math.ceil(Date.now() / 1000) + 120;
  const access = pkg.connect({ host: codeHostRuntime, resolve: async () => app });
  const probe = () =>
    access.canReach(widgets, "read", new AbortController().signal).catch((error: unknown) => error);
  gitHubAnswers(
    () =>
      new Response("Forbidden", {
        status: 403,
        headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset) },
      }),
    marker,
  );
  expect(await probe()).toMatchObject({ code: "rate_limited", retryAtMs: reset * 1000 });
  gitHubAnswers(() => {
    throw new Error("connection failed: " + marker);
  }, marker);
  const failure = await probe();
  expect(failure).toMatchObject({ code: "unavailable" });
  expect(String(failure) + JSON.stringify(failure)).not.toContain(marker);
});

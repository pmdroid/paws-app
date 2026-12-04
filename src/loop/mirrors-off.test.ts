import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { mirrorPath } from "../acp";
import { useGitReader } from "../closeout-spec";
import { systemClock } from "../core";
import {
  JobLoop,
  OutboxDispatcher,
  applyWorkItemEvent,
  beginImplementRun,
  bindWorkItemRepository,
  insertQueuedItem,
  listOpenPolicyBlocks,
  saveCheckpoint,
  type Db,
} from "../db";
import { createGitHubGitReader, type GitHubClient } from "../github";
import { createFakeTracker } from "../linear";
import { getQuestion } from "../questions";
import { askCloseoutHelp } from "./closeout-help";
import { attachOrchestrator } from "./orchestrator";
import { policyOutageNote } from "./policy-outage";
import { workspaceAdmission } from "../../test/fake-workspace";
import { tempStore } from "../../test/pglite";
import { waitFor } from "../../test/wait-for";

const NOW = 1_700_000_000_000;
const REPOSITORY = { owner: "acme", repo: "app", remoteUrl: "https://github.com/acme/app.git" };
const POLICY = [
  'specVersion: "0.1"',
  "items:",
  "  - id: test",
  "    kind: command",
  "    gate: beforePR",
  '    exec: ["true"]',
  "    timeoutSeconds: 30",
  '    ci: "test"',
  "",
].join("\n");
const TOKEN = { mode: "app" as const, tokenFor: async () => "t" };

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function githubRepository(root: string) {
  const work = join(root, "work");
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", work, ...args], { stdio: "pipe" }).toString();
  execFileSync("git", ["init", "-q", "-b", "main", work]);
  const file = join(work, ".agents/closeout.yaml");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, POLICY);
  writeFileSync(join(work, ".agents/paws.yaml"), "version: 1\ncloseout: { test: ci }\n");
  git("add", ".");
  git("-c", "user.name=Acme", "-c", "user.email=acme@example.com", "commit", "-qm", "policy");
  const main = git("rev-parse", "HEAD").trim();
  const calls: string[] = [];
  const client: GitHubClient = {
    async request({ method, path }) {
      calls.push(`${method} ${path}`);
      const route = path.replace("/repos/acme/app", "");
      if (method === "DELETE") return { status: 204, body: null };
      if (route === "/git/ref/heads/main")
        return { status: 200, body: { object: { sha: main, type: "commit" } } };
      const tree = /^\/git\/trees\/([0-9a-f]+)\?recursive=1$/.exec(route);
      if (tree)
        return {
          status: 200,
          body: {
            truncated: false,
            tree: git("ls-tree", "-r", "-t", "-z", tree[1]!)
              .split("\0")
              .filter(Boolean)
              .map((line) => {
                const [meta, entry] = line.split("\t");
                const [mode, type, sha] = meta!.split(" ");
                return { mode, type, sha, path: entry };
              }),
          },
        };
      const blob = /^\/git\/blobs\/([0-9a-f]+)$/.exec(route);
      if (blob)
        return {
          status: 200,
          body: {
            encoding: "base64",
            content: execFileSync("git", ["-C", work, "cat-file", "blob", blob[1]!]).toString(
              "base64",
            ),
          },
        };
      return { status: 404, body: { message: "Not Found" } };
    },
  };
  return { main, calls, client };
}

async function mirrorsOff() {
  const root = mkdtempSync(join(tmpdir(), "paws-mirrors-off-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const { db, close } = await tempStore();
  cleanups.push(close);
  const github = githubRepository(root);
  const pawsRoot = join(root, "paws");
  const mirror = mirrorPath(pawsRoot, REPOSITORY.owner, REPOSITORY.repo);
  useGitReader(
    createGitHubGitReader({
      locate: (path) =>
        path === mirror ? { ...REPOSITORY, client: github.client, tokenProvider: TOKEN } : null,
    }),
  );
  cleanups.push(() => useGitReader(null));
  const orchestrator = attachOrchestrator({
    store: db,
    admission: workspaceAdmission(db),
    jobs: new JobLoop(db, systemClock),
    outbox: new OutboxDispatcher(db, systemClock),
    tracker: createFakeTracker([]),
    pawsRoot,
    home: join(root, "home"),
    repositories: [REPOSITORY],
    githubMirrors: false,
    githubForRepository: () => ({
      appId: "1",
      installationId: "2",
      privateKeyPem: "unused",
      client: github.client,
      tokenProvider: TOKEN,
    }),
    remoteExecution: {
      agentForSession() {
        throw new Error("This fixture runs no agent");
      },
      agentForItem() {
        throw new Error("This fixture runs no agent");
      },
    },
  });
  cleanups.push(() => orchestrator.shutdown().catch(() => undefined));
  return { db, orchestrator, mirror, ...github };
}

async function parked(db: Db, id: string) {
  await insertQueuedItem(db, { id, sessionKey: `ses-${id}`, now: NOW });
  await bindWorkItemRepository(db, id, REPOSITORY);
  await beginImplementRun(db, id, NOW);
  await applyWorkItemEvent(db, id, "blocking_question");
  await saveCheckpoint(db, id, { phase: "awaiting_input", baseSha: "base", wipCommit: "head" });
}

test("with mirrors off, a fixed policy on main retries the item it blocked", async () => {
  const s = await mirrorsOff();
  await parked(s.db, "ENG-1");
  const broken = {
    message: ".agents/closeout.yaml: /items/0 must have required property 'exec'",
    path: ".agents/closeout.yaml",
    main: "a".repeat(40),
    commit: null,
  };
  await askCloseoutHelp(
    s.db,
    "ses-ENG-1",
    {
      itemId: "ENG-1",
      taskId: "ENG-1",
      base: "base",
      head: "head",
      policyDigest: "",
      failedChecks: [],
      retryBaseline: [],
      summary: `Closeout: blocked\nMessage: ${broken.message}`,
    },
    {
      now: NOW,
      reason: "blocked_check",
      error: await policyOutageNote(s.db, "acme/app", "ENG-1", null, broken),
      checks: [],
      policyBlock: { repository: "acme/app", unreadable: broken },
    },
  );
  const [block] = await listOpenPolicyBlocks(s.db, "acme/app");

  await s.orchestrator.checkPolicyBlocks();

  expect(await listOpenPolicyBlocks(s.db, "acme/app")).toEqual([]);
  expect(await getQuestion(s.db, block!.questionId)).toMatchObject({
    status: "answered",
    answeredBy: "paws",
    answer: `Answered by Paws: the policy on main loads again at ${s.main.slice(0, 7)}.`,
  });
  expect(existsSync(s.mirror)).toBe(false);
});

test("with mirrors off, a stopped item's paws-ci branch is deleted", async () => {
  const s = await mirrorsOff();
  await parked(s.db, "ENG-2");
  await applyWorkItemEvent(s.db, "ENG-2", "answer_stopped");

  s.orchestrator.bus.emit({ type: "stop", itemId: "ENG-2", source: "linear", requestedAt: NOW });

  await waitFor(() => s.calls.some((call) => call.startsWith("DELETE ")));
  expect(s.calls.filter((call) => call.startsWith("DELETE "))).toEqual([
    "DELETE /repos/acme/app/git/refs/heads/paws-ci/eng-2",
  ]);
  expect(existsSync(s.mirror)).toBe(false);
});

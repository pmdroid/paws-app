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
import { boundGitHubHost } from "../../packages/plugin-github/src/host";
import { createFakeRepositoryAccess, createRepositoryReader } from "../git";
import type { GitHubClient } from "../../packages/plugin-github/src/github";
import { getQuestion } from "../questions";
import { askCloseoutHelp } from "./closeout-help";
import { attachOrchestrator } from "./orchestrator";
import { policyOutageNote } from "./policy-outage";
import { workspaceAdmission } from "../../test/fake-workspace";
import { tempStore } from "../../test/pglite";
import { waitFor } from "../../test/wait-for";
import { forGitHub } from "../../test/github-repository";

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
  git("config", "uploadpack.allowFilter", "true");
  const file = join(work, ".agents/closeout.yaml");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, POLICY);
  writeFileSync(join(work, ".agents/paws.yaml"), "version: 1\ncloseout: { test: ci }\n");
  git("add", ".");
  git("-c", "user.name=Acme", "-c", "user.email=acme@example.com", "commit", "-qm", "policy");
  const main = git("rev-parse", "HEAD").trim();
  const calls: string[] = [];
  const client: GitHubClient = {
    async request({ method, path, body }) {
      calls.push(`${method} ${path}`);
      if (path === "/repos/acme/app") return { status: 200, body: { node_id: "app-id" } };
      if (path === "/repos/acme/app/git/ref/heads/paws-ci/eng-3")
        return { status: 200, body: { object: { sha: main } } };
      if (path === "/graphql") {
        const {
          variables: {
            input: { refUpdates },
          },
        } = body as { variables: { input: { refUpdates: unknown[] } } };
        expect(refUpdates).toEqual([
          {
            name: "refs/heads/paws-ci/eng-3",
            beforeOid: main,
            afterOid: "0".repeat(40),
            force: false,
          },
        ]);
        return {
          status: 200,
          body: { data: { updateRefs: { clientMutationId: "0".repeat(40) } } },
        };
      }
      if (path === "/repos/acme/app/git/ref/heads/main")
        return { status: 200, body: { object: { sha: main, type: "commit" } } };
      return { status: 404, body: { message: "Not Found" } };
    },
  };
  return { main, calls, client, access: createFakeRepositoryAccess({ "acme/app": work }) };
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
    createRepositoryReader({
      locate: (path) =>
        path === mirror ? { access: github.access, repository: "acme/app" } : null,
    }),
  );
  cleanups.push(() => useGitReader(null));
  const binding = {
    appId: "1",
    installationId: "2",
    privateKeyPem: "unused",
    client: github.client,
    tokenProvider: TOKEN,
  };
  const orchestrator = attachOrchestrator({
    store: db,
    admission: workspaceAdmission(db),
    jobs: new JobLoop(db, systemClock),
    outbox: new OutboxDispatcher(db, systemClock),
    pawsRoot,
    home: join(root, "home"),
    repositories: [REPOSITORY],
    githubMirrors: false,
    githubForRepository: forGitHub(() => binding),
    codeHostForRepository: () => boundGitHubHost(binding, github.access),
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

test("with mirrors off, stopping an item without a known CI push preserves the branch", async () => {
  const s = await mirrorsOff();
  await parked(s.db, "ENG-2");
  await applyWorkItemEvent(s.db, "ENG-2", "answer_stopped");

  s.orchestrator.bus.emit({ type: "stop", itemId: "ENG-2", source: "linear", requestedAt: NOW });

  await s.orchestrator["deleteCiBranch"]("ENG-2");
  expect(s.calls.filter((call) => !call.startsWith("GET "))).toEqual([]);
  expect(existsSync(s.mirror)).toBe(false);
});

test("with mirrors off, a stopped item's known CI tip is cleaned up with a lease", async () => {
  const s = await mirrorsOff();
  await parked(s.db, "ENG-3");
  await applyWorkItemEvent(s.db, "ENG-3", "answer_stopped");
  s.orchestrator["ciPublications"].set("ENG-3", {
    repository: "acme/app",
    branch: "paws-ci/eng-3",
    head: s.main,
  });
  s.orchestrator.bus.emit({ type: "stop", itemId: "ENG-3", source: "linear", requestedAt: NOW });
  await waitFor(() => s.calls.includes("POST /graphql"));
  expect(s.calls.filter((call) => !call.startsWith("GET "))).toEqual(["POST /graphql"]);
  expect(existsSync(s.mirror)).toBe(false);
});

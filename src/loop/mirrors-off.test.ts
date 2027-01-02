import { fixtureRepositoryConfig } from "../../test/fixture-agents";
import { boundGitHubHost, type GitHubClient } from "../../test/github-fixture";
import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { mirrorPath } from "../acp";
import { trustedOriginMain, useGitReader } from "../closeout-spec";
import { systemClock } from "../core";
import {
  JobLoop,
  OutboxDispatcher,
  applyWorkItemEvent,
  beginImplementRun,
  bindWorkItemRepository,
  getWorkItem,
  insertQueuedItem,
  listOpenPolicyBlocks,
  saveCheckpoint,
  type Db,
} from "../db";
import { createFakeRepositoryAccess, createRepositoryReader } from "../git";
import { getQuestion } from "../questions";
import { readMirrorRepositoryConfig, type RepositoryConfigReader } from "../repository-config";
import { askCloseoutHelp } from "./closeout-help";
import { attachOrchestrator } from "./orchestrator";
import { policyOutageNote } from "./policy-outage";
import { workspaceAdmission } from "../../test/fake-workspace";
import { tempStore } from "../../test/pglite";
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
  writeFileSync(join(work, ".agents/paws.yaml"), "version: 1\n");
  git("add", ".");
  git("-c", "user.name=Acme", "-c", "user.email=acme@example.com", "commit", "-qm", "policy");
  const main = git("rev-parse", "HEAD").trim();
  const calls: string[] = [];
  const updates: unknown[] = [];
  const client: GitHubClient = {
    async request({ method, path, body }) {
      calls.push(`${method} ${path}`);
      if (path === "/repos/acme/app") return { status: 200, body: { node_id: "app-id" } };
      if (path === "/graphql") {
        const {
          variables: {
            input: { refUpdates },
          },
        } = body as { variables: { input: { refUpdates: unknown[] } } };
        updates.push(...refUpdates);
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
  return {
    git,
    work,
    main,
    calls,
    updates,
    client,
    access: createFakeRepositoryAccess({ "acme/app": work }),
  };
}

async function mirrorsOff(readRepositoryConfig: RepositoryConfigReader = fixtureRepositoryConfig) {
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
  const start = () => {
    const orchestrator = attachOrchestrator({
      readRepositoryConfig,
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
        agentForItem() {
          throw new Error("This fixture runs no agent");
        },
      },
    });
    cleanups.push(() => orchestrator.shutdown().catch(() => undefined));
    return orchestrator;
  };
  return {
    db,
    start,
    orchestrator: start(),
    mirror,
    host: forGitHub(() => binding)(REPOSITORY)!,
    ...github,
  };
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

  expect(s.calls.filter((call) => !call.startsWith("GET "))).toEqual([]);
  expect(existsSync(s.mirror)).toBe(false);
});

test("with mirrors off, the last settings serve failed reads of the same main only", async () => {
  let read: RepositoryConfigReader = (mirror) => readMirrorRepositoryConfig(mirror);
  const s = await mirrorsOff((...input) => read(...input));
  const commit = (text: string) => {
    writeFileSync(join(s.work, ".agents/paws.yaml"), text);
    const as = ["-c", "user.name=Acme", "-c", "user.email=acme@example.com"];
    s.git(...as, "commit", "-qam", "settings");
  };
  commit("version: 1\nlimits: { ci_reruns: 3 }\n");
  await insertQueuedItem(s.db, { id: "ENG-3", sessionKey: "ses-ENG-3", now: NOW });
  await bindWorkItemRepository(s.db, "ENG-3", REPOSITORY);
  const item = (await getWorkItem(s.db, "ENG-3"))!;
  const reruns = async () => (await s.orchestrator.closeoutMonitor().limits!(item))?.ci_reruns;
  expect(await reruns()).toBe(3);

  const healthy = read;
  const unavailable = { vm: { packages: [] }, kind: "unavailable" as const, error: "HTTP 500" };
  read = async () => unavailable;
  expect(await reruns()).toBe(3);
  read = () => Promise.reject(new Error("Git took too long to answer."));
  expect(await reruns()).toBe(3);
  read = async () => ({ ...unavailable, retryAfterMs: 60_000 });
  expect(await reruns()).toBeUndefined();

  read = healthy;
  s.access.answers.read = { state: "refused", message: "No access to acme/app" };
  expect(await reruns()).toBeUndefined();
  delete s.access.answers.read;

  commit("version: 1\nlimits: { ci_reruns: 2 }\n");
  read = async (mirror) => {
    await trustedOriginMain(mirror);
    return unavailable;
  };
  expect(await reruns()).toBeUndefined();
  read = healthy;
  expect(await reruns()).toBe(2);
  expect(existsSync(s.mirror)).toBe(false);
});

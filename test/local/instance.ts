import { useFixtureSettings, writeAgentSettings } from "../fixture-agent-defaults";
import assert from "node:assert/strict";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { JOB_KIND, systemClock, WORK_ITEM_STATES } from "../../src/core";
import { ensureLayout, pawsPaths, type AgentSettings } from "../../src/config";
import { createCloseoutGate } from "../../src/closeout";
import {
  JobLoop,
  OutboxDispatcher,
  listJobs,
  listWorkItemsByStates,
  submitCommand,
} from "../../src/db";
import { createFakeTracker } from "../../src/linear";
import { createFakeGitHub, type GitHubClient } from "../../src/github";
import { githubClient } from "../e2e-harness";
import { startPaws } from "../../src/index";
import { attachOrchestrator, type AgentLaunch } from "../../src/loop";
import { handleStatusRequest, parseIssueListResponse } from "../../src/dashboard";
import { parseQuestionListResponse } from "../../src/dashboard/src/contract";
import type { FakeScript, FakeStep } from "../../src/acp/testing/script";
import { probeBoundaries } from "./probes";
import { probeRunnerProtocol } from "./runner-protocol";
import { probeRunnerDaemon } from "./runner-daemon";
import { probeRunnerRepositoryAccess } from "./runner-repository-access";
import { workspaceAdmission } from "../fake-workspace";
import { tempStore } from "../pglite";

const root = process.env.PAWS_VERIFY_ROOT;
assert(root && realpathSync(root) === root && basename(root).startsWith("paws-verify-"));
assert.equal(realpathSync(process.env.HOME!), join(root, "home"));
assert.equal(realpathSync(process.env.KYOTOAGENT_ROOT!), join(root, "home", ".kyotoagent"));
assert.equal(process.env.PAWS_HOME, join(root, "home", ".paws"));
const mode = process.argv[2] ?? "check";
const evidenceRoot: string = root;
const nativeFetch = globalThis.fetch;
const network: string[] = [];
globalThis.fetch = ((input, init) => {
  const url = new URL(
    typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
  );
  network.push(url.href);
  if (url.hostname !== "127.0.0.1") throw new Error(`Non-loopback request refused: ${url.origin}`);
  return nativeFetch(input, init);
}) as typeof fetch;
const observations: { name: string; passed: boolean; observed: unknown }[] = [];
function observe(name: string, passed: boolean, observed: unknown) {
  observations.push({ name, passed, observed });
  console.log(`${passed ? "PASS" : "FAIL"} ${name}: ${JSON.stringify(observed)}`);
}
function save(name: string, value: unknown) {
  writeFileSync(join(evidenceRoot, name), JSON.stringify(value, null, 2));
}
async function git(...args: string[]) {
  const child = Bun.spawn(["git", ...args], { stdout: "pipe", stderr: "pipe" });
  const [exit, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  assert.equal(exit, 0, `git ${args.join(" ")}: ${stderr}`);
  return stdout.trim();
}
const fakeAgent = resolve(import.meta.dir, "../../src/acp/testing/fake-agent.ts");
const policy = `specVersion: "0.1"
retry:
  maxFailedAttemptsPerItem: 3
  scope: task
items:
  - id: test
    kind: command
    gate: beforePR
    exec: ["bun", "test", "check.test.ts"]
    timeoutSeconds: 10
  - id: review
    kind: review
    gate: beforePR
    skill: .agents/skills/local-review/SKILL.md
    independence:
      differentSession: true
      differentModel: true
    failOn: P1
`;
const reviewInstruction = "LOCAL_REVIEW_SENTINEL: verify the complete issue acceptance criteria.";
const issueBody = "ACCEPTANCE_SENTINEL: preserve archived rows when the team answers yes.";
const productQuestion = "Include archived rows?";
const answer = "yes";
const token = "local-fake-token";
async function scenario(
  name: string,
  reviewerText = "[]",
  implementer = "claude",
  settings?: AgentSettings,
) {
  const dir = join(evidenceRoot, name);
  const pawsRoot = join(dir, "paws");
  const bare = join(dir, "origin.git");
  const seed = join(dir, "seed");
  ensureLayout(pawsPaths(pawsRoot));
  useFixtureSettings(pawsRoot, `[agents]\nimplementer = "${implementer}"\n`);
  if (settings) await writeAgentSettings(pawsRoot, settings);
  await git("init", "--bare", "-b", "main", bare);
  await git("clone", bare, seed);
  mkdirSync(join(seed, ".agents/skills/local-review"), { recursive: true });
  writeFileSync(join(seed, ".agents/closeout.yaml"), policy);
  writeFileSync(join(seed, ".agents/skills/local-review/SKILL.md"), reviewInstruction);
  writeFileSync(
    join(seed, "check.test.ts"),
    'import { expect, test } from "bun:test";\nimport { readFileSync } from "node:fs";\ntest("acceptance", () => expect(readFileSync("result.txt", "utf8")).toBe("yes\\n"));\n',
  );
  await git("-C", seed, "add", ".");
  await git("-C", seed, "commit", "-m", "Seed local acceptance policy");
  await git("-C", seed, "push", "origin", "HEAD:main");
  const initialHead = await git("--git-dir", bare, "rev-parse", "main");
  const pulls = createFakeGitHub();
  const requests: unknown[] = [];
  const json = (body: unknown, status = 200) => Response.json(body, { status });
  const linear = createFakeTracker([
    {
      linearIssueId: "issue-1",
      identifier: "LOCAL-1",
      title: "Local epic",
      description: issueBody,
      subIssues: [2, 3].map((number) => ({
        linearIssueId: `issue-${number}`,
        identifier: `LOCAL-${number}`,
        title: `Implement local item ${number}`,
        description: issueBody,
      })),
    },
  ]);
  linear.deps.set("issue-3", [
    { blockerLinearIssueId: "issue-2", blockedLinearIssueId: "issue-3" },
  ]);
  const repository = { owner: "local", repo: "fixture", remoteUrl: bare };
  const github = githubClient(bare, pulls, [], repository);
  const client: GitHubClient = {
    async request(request) {
      requests.push(request);
      if (request.method === "PUT" && request.path.endsWith("/merge")) {
        const number = Number(request.path.split("/").at(-2));
        const branch = pulls.opened[number - 1]?.head;
        assert(branch);
        assert.equal(
          await git("--git-dir", bare, "rev-parse", branch),
          (request.body as { sha: string }).sha,
        );
      }
      return github.request(request);
    },
  };
  const { db, close } = await tempStore();
  const jobs = new JobLoop(db, systemClock);
  const outbox = new OutboxDispatcher(db, systemClock);
  const launches: Parameters<AgentLaunch>[0][] = [];
  const launch: AgentLaunch = (input) => {
    launches.push(input);
    const sequence = launches.length;
    const chunk = (text: string): FakeStep => ({
      type: "update",
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
    });
    const write = (file: string, content: string): FakeStep => ({
      type: "fs_write",
      path: join(input.worktree, file),
      content,
    });
    const steps: FakeStep[] = [];
    if (input.purpose === "review") steps.push(chunk(reviewerText));
    if (input.purpose === "fix") steps.push(write("result.txt", "yes\n"));
    if (input.purpose === "implement") {
      if (secondItem(input.itemId) && !input.prompt.includes(`Answer: ${answer}`)) {
        steps.push({ type: "ask_team", question: productQuestion, options: ["yes", "no"] });
      } else {
        steps.push(
          ...["I", " will", " check", " locally."].map(chunk),
          {
            type: "update",
            update: { sessionUpdate: "tool_call", toolCallId: "check", title: "Check locally" },
          },
          write("result.txt", name === "happy" && secondItem(input.itemId) ? "broken\n" : "yes\n"),
          write(`${input.itemId}.txt`, "done\n"),
          ...["Verified", " locally."].map(chunk),
        );
      }
    }
    const agent = input.profile?.agent ?? (input.role === "reviewer" ? "codex" : "claude");
    const defaultModels = {
      claude: "test-claude-model",
      codex: "test-codex-model",
      grok: "test-grok-model",
      opencode: "test-opencode-model",
    };
    const selectedModel = input.profile?.model ?? defaultModels[agent];
    const script: FakeScript = {
      model: defaultModels[agent],
      models: [...new Set([defaultModels[agent], selectedModel])],
      steps: [...steps, { type: "end", stopReason: "end_turn" }],
    };
    const scriptPath = join(dir, `agent-${sequence}.json`);
    writeFileSync(scriptPath, JSON.stringify(script));
    return {
      command: "timeout",
      args: [
        "--signal=TERM",
        "--kill-after=2s",
        "30s",
        process.execPath,
        "--no-env-file",
        fakeAgent,
        join(dir, `agent-${sequence}-result.json`),
        scriptPath,
      ],
      env: {
        ...process.env,
        PAWS_HOME: pawsRoot,
      },
    };
  };
  const orchestrator = attachOrchestrator({
    store: db,
    admission: workspaceAdmission(db),
    jobs,
    outbox,
    pawsRoot,
    home: process.env.HOME,
    tracker: linear,
    repositories: [repository],
    // Exercise all reviewer retries without waiting for production backoff.
    closeoutGate: (options) => createCloseoutGate({ ...options, reviewRetryDelaysMs: [0, 0, 0] }),
    githubForRepository: () => ({
      appId: "",
      installationId: "",
      privateKeyPem: "",
      client,
      tokenProvider: { mode: "token", tokenFor: async () => token },
    }),
    launch,
  });
  let interrupted = false;
  const interrupt = async () => {
    interrupted = true;
    for (const item of await listWorkItemsByStates(db, WORK_ITEM_STATES)) {
      if (["merged", "cancelled", "failed"].includes(item.state)) continue;
      await submitCommand(db, orchestrator.bus, {
        type: "stop",
        itemId: item.id,
        source: "linear",
        requestedAt: Date.now(),
      });
    }
  };
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  await orchestrator.onLinearEvent({
    dedupeKey: "local-created",
    deliveryId: null,
    source: "poll",
    action: "created",
    sessionId: "issue-1",
    issueId: "issue-1",
    activityId: null,
    body: null,
    signal: null,
    updatedAtMs: Date.now(),
    payload: "{}",
  });
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (new URL(request.url).pathname === "/__fixture")
        return json({
          progress: linear.progress,
          questions: linear.questions,
          pulls: pulls.opened,
          merged: pulls.merged,
        });
      return (
        (await handleStatusRequest(request, { store: db, env: {} })) ??
        new Response("Not found", { status: 404 })
      );
    },
  });
  const origin = `http://127.0.0.1:${server.port}`;
  let parked: string[] | undefined;
  try {
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      if (interrupted) break;
      const items = await listWorkItemsByStates(db, WORK_ITEM_STATES);
      if (
        items.some((item) => item.state === "failed") ||
        (items.length === 2 && items.every((item) => item.state === "merged"))
      )
        break;

      // Wait for the question job to settle before resuming the item. Setup and review
      // questions must stay unanswered so the negative scenarios can inspect them.
      const question = linear.questions.at(-1);
      if (question && items.some((item) => item.state === "awaiting_input")) {
        if (!question.body.includes(productQuestion)) break;
        if (parked) throw new Error("The agent repeated the product question after the answer");
        parked = items.map((item) => item.state);
        const parkedQuestions = await (await fetch(`${origin}/api/questions`)).json();
        save(`${name}-parked.json`, parkedQuestions);
        const parsed = parseQuestionListResponse(parkedQuestions);
        if (name === "happy")
          observe(
            "live question exposes its source-thread handoff",
            parsed.ok && parsed.response.questions.some((entry) => entry.links.length > 0),
            parsed.ok
              ? parsed.response.questions.map(({ id, links }) => ({ id, links }))
              : parsed.error,
          );
        await orchestrator.onLinearEvent({
          dedupeKey: "local-answer",
          deliveryId: null,
          source: "webhook",
          action: "prompted",
          sessionId: question.sessionId,
          issueId: null,
          activityId: "local-answer",
          actorId: "teammate",
          body: answer,
          signal: null,
          updatedAtMs: Date.now(),
          payload: "{}",
        });
      }
      await orchestrator.reconcileExecution();
      const job = await jobs.tick();
      await outbox.tick();
      // A malformed review defers re-verification. Inspect the retry instead of waiting for it.
      if (name === "malformed-review" && job?.queue === JOB_KIND.reverify) break;
      await Bun.sleep(20);
    }
    await orchestrator.flushPosts();
    await outbox.idle();
    while ((await outbox.tick()).length) await outbox.idle();
    const issues = await (await fetch(`${origin}/api/issues`)).json();
    assert(parseIssueListResponse(issues).ok);
    const states = (await listWorkItemsByStates(db, WORK_ITEM_STATES)).map((item) => item.state);
    const finalHead = await git("--git-dir", bare, "rev-parse", "main");
    const finalContent = await git("--git-dir", bare, "show", "main:result.txt").catch(() => null);
    const result = {
      finalContent,
      states,
      parked,
      initialHead,
      finalHead,
      launches,
      questions: linear.questions,
      progress: linear.progress,
      pulls: pulls.opened,
      merged: pulls.merged,
      requests,
      jobs: await listJobs(db),
      issues,
    };
    save(`${name}.json`, result);
    if (mode === "serve" && !interrupted) {
      console.log(
        `Throwaway dashboard: ${origin}/dashboard\nFake issue thread: ${origin}/__fixture\nPID ${process.pid}; HOME ${process.env.HOME}; root ${process.env.KYOTOAGENT_ROOT}; expires in 300 seconds.`,
      );
      await new Promise<void>((done) => {
        const timer = setTimeout(finish, 300_000);
        function finish() {
          clearTimeout(timer);
          process.off("SIGINT", finish);
          process.off("SIGTERM", finish);
          done();
        }
        process.on("SIGINT", finish);
        process.on("SIGTERM", finish);
      });
    }
    return result;
  } finally {
    await server.stop(true);
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
    await orchestrator.shutdown();
    await outbox.idle();
    await close();
  }
}

try {
  const fresh = await startPaws({
    PAWS_HOME: process.env.PAWS_HOME,
    PAWS_PORT: "0",
    PAWS_DEFAULT_IMPLEMENTER_AGENT: "claude",
    PAWS_DEFAULT_IMPLEMENTER_MODEL: "opus",
    PAWS_DEFAULT_IMPLEMENTER_EFFORT: "medium",
    PAWS_DEFAULT_CI_FIX_ATTEMPTS: "4",
  });
  try {
    const origin = `http://127.0.0.1:${fresh.server.port}`;
    const rootResponse = await fetch(origin);
    const health = await (await fetch(`${origin}/health`)).json();
    const status = await (await fetch(`${origin}/api/issues`)).json();
    const parsed = parseIssueListResponse(status);
    const source = parsed.ok ? parsed.response.source : null;
    const healthy =
      typeof health === "object" && health !== null && "ok" in health && health.ok === true;
    const page = await fetch(`${origin}/dashboard`);
    const pageText = await page.text();
    const agentSettingsResponse = await fetch(`${origin}/api/settings/agents`);
    const { defaults, merge } = (await agentSettingsResponse.json()) as Record<string, unknown>;
    const webhook = await fetch(`${origin}/webhooks/linear`, { method: "POST", body: "{}" });
    save("fresh.json", {
      rootStatus: rootResponse.status,
      health,
      status,
      pageStatus: page.status,
      webhookStatus: webhook.status,
    });
    observe(
      "fresh instance serves health, live status and built dashboard with webhooks off",
      healthy &&
        source === "live" &&
        page.ok &&
        pageText.includes("<script") &&
        webhook.status === 404,
      { health, source, pageStatus: page.status, webhookStatus: webhook.status },
    );
    observe("documented root URL opens the dashboard", rootResponse.ok, rootResponse.status);
    observe(
      "fresh instance exposes the environment defaults through agent settings",
      agentSettingsResponse.ok &&
        Bun.deepEquals(defaults, {
          implementer: {
            agent: "claude",
            model: "opus",
            effort: "medium",
            source: { variable: "PAWS_DEFAULT_IMPLEMENTER_AGENT" },
            sources: {
              agent: { source: "environment", variable: "PAWS_DEFAULT_IMPLEMENTER_AGENT" },
              model: { source: "environment", variable: "PAWS_DEFAULT_IMPLEMENTER_MODEL" },
              effort: { source: "environment", variable: "PAWS_DEFAULT_IMPLEMENTER_EFFORT" },
            },
          },
          reviewer: {
            agent: "codex",
            model: null,
            source: { variable: "PAWS_DEFAULT_REVIEWER_AGENT" },
            sources: {},
          },
        }) &&
        Bun.deepEquals(merge, {
          ciFixAttempts: 4,
          source: { source: "environment", variable: "PAWS_DEFAULT_CI_FIX_ATTEMPTS" },
        }),
      { defaults, merge },
    );
  } finally {
    await fresh.stop();
  }
  const happy = await scenario("happy");
  observe(
    "two items merge in dependency order after a question and a real failing check/fix",
    happy.states.join() === "merged,merged" &&
      happy.initialHead !== happy.finalHead &&
      happy.finalContent === "yes" &&
      happy.questions.length === 1 &&
      happy.launches.some(
        (run) =>
          run.purpose === "fix" &&
          secondItem(run.itemId) &&
          run.prompt.includes("test (command): failed"),
      ) &&
      JSON.stringify(happy.parked) === '["awaiting_input","queued"]' &&
      happy.merged.length === 2 &&
      happy.merged.every((pull, index) => pull.number === index + 1),
    { states: happy.states, parked: happy.parked, merges: happy.merged.length },
  );
  const publications = happy.requests.filter(
    (request) =>
      typeof request === "object" &&
      request !== null &&
      "method" in request &&
      "path" in request &&
      request.method === "POST" &&
      request.path === "/repos/local/fixture/pulls",
  );
  observe(
    "Linear work publishes GitHub pull requests with issue references and evidence",
    publications.length === 2 &&
      happy.pulls.length === 2 &&
      happy.pulls.every(
        (pull, index) =>
          pull.body.startsWith(`Fixes LOCAL-${index + 2}\n`) &&
          pull.body.includes("Closeout: accepted") &&
          !pull.body.includes("Closes #"),
      ),
    { publications, pulls: happy.pulls },
  );
  const opened = "Opened https://github.com/local/fixture/pull/";
  const announcements = happy.progress.filter(
    (update) => update.kind === "response" && update.body.includes(opened),
  );
  observe(
    "completion reports each pull request without posting an epic summary or a standalone agent turn",
    announcements.length === 2 &&
      happy.merged.length === 2 &&
      happy.merged.every(({ number }) =>
        announcements.some((update) => update.body.includes(`${opened}${number}.`)),
      ) &&
      !happy.progress.some(
        (update) =>
          update.body.includes("Epic complete.") ||
          update.body.includes("Epic abandoned.") ||
          update.body.startsWith("I will") ||
          (update.body.startsWith("Verified locally.") && !announcements.includes(update)),
      ),
    happy.progress.map((update) => update.body),
  );
  const implementations = happy.launches
    .filter((run) => run.purpose === "implement")
    .map((run) => ({
      item: run.itemId,
      brief: run.prompt.includes(issueBody),
      answered: run.prompt.includes(`Answer: ${answer}`),
    }));
  observe(
    "implementation receives issue acceptance criteria and the answer on restart",
    implementations.some((run) => secondItem(run.item) && run.answered) &&
      implementations.every((run) => run.brief),
    implementations,
  );
  // Closeout passes the commit range and issue brief to the native review command.
  const reviews = happy.launches.filter((run) => run.purpose === "review");
  observe(
    "review receives the issue brief and each merged head without an inline skill",
    reviews.length > 0 &&
      reviews.every(
        (run) => run.prompt.includes(issueBody) && !run.prompt.includes(reviewInstruction),
      ) &&
      happy.merged.every(({ expectedHeadSha }) =>
        reviews.some((run) => run.prompt.includes(`..${expectedHeadSha}`)),
      ),
    reviews.map((run) => run.prompt.split("\n")[0]),
  );
  if (mode !== "serve" && mode !== "workflows") {
    await probeBoundaries(evidenceRoot, observe);
    probeRunnerProtocol(evidenceRoot, observe);
    await probeRunnerDaemon(join(evidenceRoot, "runner-daemon"), observe);
    await probeRunnerRepositoryAccess(join(evidenceRoot, "runner-repository-access"), observe);
  }
  if (mode !== "serve") {
    const malformed = await scenario("malformed-review", "I could not review this change.");
    observe(
      "malformed reviewer output blocks merging",
      malformed.launches.some((run) => run.purpose === "review") &&
        malformed.jobs.some((job) => job.queue === JOB_KIND.reverify && job.status === "pending") &&
        malformed.pulls.length === 0 &&
        malformed.merged.length === 0,
      {
        states: malformed.states,
        merges: malformed.merged.length,
      },
    );
    const codex = await scenario("codex", "[]", "codex", {
      defaults: {
        implementer: { agent: "codex", model: "test-codex-implementer" },
        reviewer: { agent: "codex", model: "test-codex-reviewer" },
      },
    });
    observe(
      "advertised Codex implementer completes independent review",
      codex.states.join() === "merged,merged" &&
        codex.launches.some(
          (run) => run.purpose === "implement" && run.profile?.model === "test-codex-implementer",
        ) &&
        codex.launches.some(
          (run) => run.purpose === "review" && run.profile?.model === "test-codex-reviewer",
        ),
      {
        states: codex.states,
        merges: codex.merged.length,
        profiles: codex.launches
          .filter((launch) => launch.purpose !== "prepare")
          .map((launch) => launch.profile),
      },
    );
    const incompatible = await scenario("same-model", "[]", "codex");
    observe(
      "same-model reviewer is rejected before implementation",
      incompatible.questions.some((question) =>
        question.body.includes("different reviewer model"),
      ) &&
        incompatible.merged.length === 0 &&
        !incompatible.launches.some((launch) => launch.purpose === "implement"),
      {
        states: incompatible.states,
        launches: incompatible.launches.map((launch) => launch.purpose),
      },
    );
  }
} catch (error) {
  observe(
    "verification harness completed",
    false,
    error instanceof Error ? error.stack : String(error),
  );
} finally {
  save("observations.json", observations);
  save("network.json", network);
  globalThis.fetch = nativeFetch;
}
process.exitCode = observations.some((observation) => !observation.passed) ? 1 : 0;

function secondItem(itemId: string): boolean {
  return /^LOCAL-2(-|$)/.test(itemId);
}

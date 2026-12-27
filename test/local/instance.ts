import "../linear-engine";
import { useFixtureSettings } from "../fixture-agent-defaults";
import { writeAgentSettings } from "../fixture-agent-defaults";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { systemClock, WORK_ITEM_STATES } from "../../src/core";
import { createCloseoutGate } from "../../src/closeout";
import { useGitReader } from "../../src/closeout-spec";
import { type AgentSettings } from "../../src/config";
import {
  JobLoop,
  OutboxDispatcher,
  listJobs,
  listWorkItemsByStates,
  submitCommand,
} from "../../src/db";
import { createFakeGitHub, type GitHubClient } from "../../packages/plugin-github/src/github";
import { startPaws } from "../../src/index";
import type { AgentLaunch } from "../../src/loop";
import { handleStatusRequest, parseIssueListResponse } from "../../src/dashboard";
import { parseQuestionListResponse } from "../../src/dashboard/src/contract";
import type { FakeScript, FakeStep } from "../../src/acp/testing/script";
import { probeBoundaries } from "./probes";
import { probeRunnerProtocol } from "./runner-protocol";
import { probeRunnerDaemon } from "./runner-daemon";
import { probeRunnerRepositoryAccess } from "./runner-repository-access";
import { localEnv, openLocalPaws, ownPage } from "../local-paws";
import { githubClient } from "../e2e-harness";
import { tempStore } from "../pglite";
import { seed as seedRows } from "../pglite-fixtures";
import { forGitHub } from "../github-repository";
import { askedQuestions, attachTestWork, postedTexts, testIssue } from "../start-work";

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
  mkdirSync(pawsRoot, { recursive: true });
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
  const work = [
    testIssue("LOCAL-2", { title: "Implement local item 2", description: issueBody }),
    testIssue("LOCAL-3", {
      title: "Implement local item 3",
      description: issueBody,
      blockedBy: ["issue-LOCAL-2"],
    }),
  ];
  const host = githubClient(bare, pulls, [], { owner: "local", repo: "fixture" });
  const client: GitHubClient = {
    request(request) {
      requests.push(request);
      return host.request(request);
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
    const steps: FakeStep[] =
      input.purpose === "review"
        ? [chunk(reviewerText)]
        : input.purpose === "fix"
          ? [write("result.txt", "yes\n")]
          : [
              ...["I", " will", " check", " locally."].map(chunk),
              {
                type: "update",
                update: { sessionUpdate: "tool_call", toolCallId: "check", title: "Check locally" },
              },
              ...(input.itemId === "LOCAL-2" &&
              launches.filter((run) => run.purpose === "implement").length === 1
                ? [
                    {
                      type: "ask_team" as const,
                      question: "Include archived rows?",
                      options: ["yes", "no"],
                    },
                  ]
                : []),
              write(
                "result.txt",
                name === "happy" && input.itemId === "LOCAL-2" ? "broken\n" : "yes\n",
              ),
              write(`${input.itemId}.txt`, "done\n"),
              ...["Verified", " locally."].map(chunk),
            ];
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
  const orchestrator = attachTestWork({
    store: db,
    jobs,
    outbox,
    pawsRoot,
    home: process.env.HOME,
    repositories: [{ owner: "local", repo: "fixture", remoteUrl: bare }],
    issues: work,
    closeoutGate: (gate) => createCloseoutGate({ ...gate, reviewRetryDelaysMs: [0, 0, 0] }),
    githubForRepository: forGitHub(() => ({
      appId: "",
      installationId: "",
      privateKeyPem: "",
      client,
      tokenProvider: { mode: "token", tokenFor: async () => token },
    })),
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
        source: "dashboard",
        requestedAt: Date.now(),
      });
    }
  };
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  for (const { identifier } of work) {
    const { id, key, brief } = await orchestrator.startIssue(identifier);
    // Why: Intake saves the source's closing line, and a directly started test issue has none.
    await seedRows(db, (q) =>
      q.orm
        .update(q.t.workItem)
        .set({ brief: { ...brief!, closingLine: `Fixes ${key}` } })
        .where(eq(q.t.workItem.id, id)),
    );
  }
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (new URL(request.url).pathname === "/__fixture")
        return json({
          progress: await postedTexts(db),
          questions: await askedQuestions(db),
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
  let stopped = false;
  let answered = false;
  let parked: unknown;
  const answerer = (async () => {
    for (;;) {
      if (stopped) return;
      if (!answered && (await askedQuestions(db)).length > 0) {
        answered = true;
        parked = (await listWorkItemsByStates(db, WORK_ITEM_STATES)).map((item) => item.state);
        const parkedQuestions = await (await fetch(`${origin}/api/questions`)).json();
        save(`${name}-parked.json`, parkedQuestions);
        const parsed = parseQuestionListResponse(parkedQuestions);
        if (name === "happy")
          observe(
            "a live question can be answered in the dashboard",
            parsed.ok &&
              parsed.response.questions.length === 1 &&
              parsed.response.questions[0]!.title === "Include archived rows?" &&
              parsed.response.questions[0]!.answerable &&
              parsed.response.questions[0]!.options.join() === "yes,no",
            parsed.ok ? parsed.response.questions : parsed.error,
          );
        assert.equal(await orchestrator.answerQuestion("yes"), "answered");
      }
      await Bun.sleep(10);
    }
  })();
  try {
    const deadline = Date.now() + 60_000;
    while (
      (await listWorkItemsByStates(db, WORK_ITEM_STATES)).length === 0 &&
      Date.now() < deadline
    )
      await Bun.sleep(20);
    while (Date.now() < deadline) {
      if (interrupted) break;
      const items = await listWorkItemsByStates(db, WORK_ITEM_STATES);
      if (
        items.some((item) => ["failed"].includes(item.state)) ||
        (name !== "happy" && items.some((item) => item.state === "awaiting_input") && answered) ||
        items.every((item) => item.state === "merged")
      )
        break;
      if ((await jobs.tick()) === null) await orchestrator.reconcileExecution();
      await Bun.sleep(20);
    }
    stopped = true;
    await answerer;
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
      progress: await postedTexts(db),
      pulls: pulls.opened,
      merged: pulls.merged,
      requests,
      jobs: await listJobs(db),
      issues,
    };
    save(`${name}.json`, result);
    if (mode === "serve" && !interrupted) {
      console.log(
        `Throwaway dashboard: ${origin}/dashboard\nPosts, questions and pull requests: ${origin}/__fixture\nPID ${process.pid}; HOME ${process.env.HOME}; root ${process.env.KYOTOAGENT_ROOT}; expires in 300 seconds.`,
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
    stopped = true;
    await answerer;
    await server.stop(true);
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
    await close();
  }
}

try {
  const fresh = await startPaws({
    ...localEnv(process.env.PAWS_HOME!),
    PAWS_DEFAULT_IMPLEMENTER_AGENT: "claude",
    PAWS_DEFAULT_IMPLEMENTER_MODEL: "opus",
    PAWS_DEFAULT_IMPLEMENTER_EFFORT: "medium",
    PAWS_DEFAULT_CI_FIX_ATTEMPTS: "4",
  });
  try {
    const origin = `http://127.0.0.1:${fresh.server.port}`;
    const local = await openLocalPaws(fresh.server);
    const rootResponse = await local.request("/");
    const health = await (await fetch(`${origin}/health`)).json();
    const status = await (await local.request("/api/issues")).json();
    const parsed = parseIssueListResponse(status);
    const source = parsed.ok ? parsed.response.source : null;
    const healthy =
      typeof health === "object" && health !== null && "ok" in health && health.ok === true;
    const page = await local.request("/dashboard");
    const pageText = await page.text();
    const agentSettingsResponse = await local.request("/api/settings/agents");
    const { defaults, merge } = (await agentSettingsResponse.json()) as Record<string, unknown>;
    const webhook = await fetch(`${origin}/webhooks/linear`, {
      method: "POST",
      headers: ownPage(origin),
      body: "{}",
    });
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
    // Why: The server reads Git from the host. The scenarios below use a bare repository on disk.
    useGitReader(null);
  }
  const happy = await scenario("happy");
  observe(
    "two items merge in dependency order after a question and a real failing check/fix",
    happy.states.join() === "merged,merged" &&
      happy.initialHead !== happy.finalHead &&
      happy.finalContent === "yes" &&
      happy.launches.some((run) => run.purpose === "fix") &&
      JSON.stringify(happy.parked) === '["awaiting_input","queued"]' &&
      happy.merged.length === 2,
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
    "work from an issue publishes GitHub pull requests with issue references and evidence",
    publications.length === 2 &&
      happy.pulls.length === 2 &&
      happy.pulls.every(
        (pull, index) =>
          pull.body.startsWith(`Fixes LOCAL-${index + 2}\n`) &&
          pull.body.includes("Closeout") &&
          !pull.body.includes("Closes #"),
      ),
    { publications, pulls: happy.pulls },
  );
  observe(
    "completion does not post a raw turn as progress",
    !happy.progress.some(
      ({ kind, body }) =>
        body.includes("I will check locally") ||
        (kind !== "response" && body.includes("Verified locally")),
    ),
    happy.progress.map(({ kind, body }) => ({ kind, body })),
  );
  observe(
    "implementation receives issue acceptance criteria",
    happy.launches
      .filter((run) => run.purpose === "implement")
      .every((run) => run.prompt.includes(issueBody)),
    happy.launches.find((run) => run.purpose === "implement")?.prompt,
  );
  const reviews = happy.launches.filter((run) => run.purpose === "review");
  observe(
    "the review command receives the issue acceptance criteria",
    reviews.length > 0 &&
      reviews.every(
        (run) => run.prompt.includes("agent's review command") && run.prompt.includes(issueBody),
      ),
    reviews[0]?.prompt,
  );
  if (mode !== "serve") {
    await probeBoundaries(evidenceRoot, observe);
    probeRunnerProtocol(evidenceRoot, observe);
    await probeRunnerDaemon(join(evidenceRoot, "runner-daemon"), observe);
    await probeRunnerRepositoryAccess(join(evidenceRoot, "runner-repository-access"), observe);
    const malformed = await scenario("malformed-review", "I could not review this change.");
    observe("malformed reviewer output blocks merging", malformed.merged.length === 0, {
      states: malformed.states,
      merges: malformed.merged.length,
    });
    const codex = await scenario("codex", "[]", "codex", {
      defaults: {
        implementer: { agent: "codex", model: "test-codex-implementer" },
        reviewer: { agent: "codex", model: "test-codex-reviewer" },
      },
    });
    observe(
      "advertised Codex implementer completes independent review",
      codex.states.join() === "merged,merged",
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

import { AgentExitUnconfirmed } from "../src/process";
import { existsSync, readFileSync } from "node:fs";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  createFakeReviewCommandRunner,
  createReviewCommandRunner,
  findingsJsonSchema,
  parseReviewEvents as parseEvents,
  runReviewCommand,
  type Finding,
  type ReviewCommandRequest,
  type ReviewCommandRunner,
} from "../src/closeout-spec";
import { agentRunner } from "../src/plugins";

type ReviewCommandAgent = "claude" | "codex";
const reviewer = (agent: ReviewCommandAgent) => agentRunner(agent);
const parseReviewEvents = (agent: ReviewCommandAgent, stdout: string) =>
  parseEvents(reviewer(agent).review, stdout);
type Launch = Parameters<ReturnType<typeof reviewer>["review"]["start"]>[0];
const reviewArgv = ({ agent, ...input }: Launch & { agent: ReviewCommandAgent }) =>
  reviewer(agent).review.start(input);
type Reask = Parameters<ReturnType<typeof reviewer>["review"]["askAgain"]>[0];
const reaskArgv = ({ agent, ...input }: Reask & { agent: ReviewCommandAgent }) =>
  reviewer(agent).review.askAgain(input);

const BASE = "a".repeat(40);
const HEAD = "b".repeat(40);

const finding = (severity: Finding["severity"], explanation: string): Finding => ({
  severity,
  location: "src/reviewed.ts",
  explanation,
  evidence: `${severity} observation`,
});

const jsonl = (...events: unknown[]) => events.map((event) => JSON.stringify(event)).join("\n");

const codexEvents = (thread: string, text: string, ...commands: unknown[]) =>
  jsonl(
    { type: "thread.started", thread_id: thread },
    { type: "turn.started" },
    ...commands,
    { type: "item.completed", item: { id: "item_0", type: "reasoning", text: "Reading git diff" } },
    { type: "item.completed", item: { id: "item_1", type: "agent_message", text } },
    { type: "turn.completed", usage: { input_tokens: 10, output_tokens: 5 } },
  );

const claudeEvents = (session: string, model: string, result: Record<string, unknown>) =>
  jsonl(
    { type: "system", subtype: "init", session_id: session, model, cwd: "/tmp" },
    { type: "assistant", session_id: session, message: { model, content: [] } },
    { type: "result", subtype: "success", is_error: false, session_id: session, ...result },
  );

const ok = (stdout: string) => ({ exitCode: 0, stdout, stderr: "" });

test("reads Codex review usage without counting cache reads or reasoning twice", () => {
  const stdout = [
    '{"type":"thread.started","thread_id":"thread-1"}',
    '{"type":"item.completed","item":{"id":"item_1","type":"agent_message","text":"[]"}}',
    '{"type":"turn.completed","usage":{"input_tokens":1234,"cached_input_tokens":1000,"output_tokens":80,"reasoning_output_tokens":30}}',
  ].join("\n");
  expect(parseReviewEvents("codex", stdout).usage).toEqual({
    tokens: {
      inputTokens: 234,
      cachedReadTokens: 1000,
      outputTokens: 80,
      thoughtTokens: 30,
      totalTokens: 1314,
    },
  });
});

test("reads Claude review usage and USD cost from the result event", () => {
  const stdout = [
    '{"type":"system","subtype":"init","session_id":"session-1","model":"claude-sonnet"}',
    '{"type":"result","subtype":"success","session_id":"session-1","structured_output":[],"usage":{"input_tokens":12,"cache_read_input_tokens":1000,"cache_creation_input_tokens":80,"output_tokens":50},"total_cost_usd":0.0123}',
  ].join("\n");
  expect(parseReviewEvents("claude", stdout).usage).toEqual({
    tokens: {
      inputTokens: 12,
      cachedReadTokens: 1000,
      cachedWriteTokens: 80,
      outputTokens: 50,
      totalTokens: 1142,
    },
    cost: { amount: 0.0123, currency: "USD" },
  });
});

test("leaves usage absent when the result events report none", () => {
  expect(parseReviewEvents("codex", '{"type":"turn.completed"}')).not.toHaveProperty("usage");
  expect(parseReviewEvents("claude", '{"type":"result","result":"[]"}')).not.toHaveProperty(
    "usage",
  );
});

test("keeps unknown counts absent and preserves reported zeroes", () => {
  const stdout = '{"type":"turn.completed","usage":{"input_tokens":100,"output_tokens":0}}';
  expect(parseReviewEvents("codex", stdout).usage).toEqual({
    tokens: { outputTokens: 0, totalTokens: 100 },
  });
});

describe("runReviewCommand runs the agent's review command", () => {
  let cwd: string;
  beforeEach(async () => {
    cwd = await mkdtemp(path.join(tmpdir(), "paws-review-cwd-"));
  });
  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  const review = (
    runner: ReviewCommandRunner,
    agent: ReviewCommandAgent,
    model: string,
    extra: { base?: string; instructions?: string } = {},
  ) =>
    runReviewCommand(runner, {
      agent: reviewer(agent),
      model,
      base: BASE,
      head: HEAD,
      cwd,
      ...extra,
    });

  const execution = (command: string, exit: number, output: string) => ({
    type: "item.completed",
    item: {
      type: "command_execution",
      command,
      exit_code: exit,
      status: exit === 0 ? "completed" : "failed",
      aggregated_output: output,
    },
  });
  const denied = execution("cat add.py", 1, "private output");
  const failedRead = ok(codexEvents("thread", "[]", denied));

  test("a failed inspection cannot produce a clean Codex review", async () => {
    for (const events of [
      [failedRead],
      [
        ok(
          codexEvents(
            "thread",
            "[]",
            denied,
            execution("pwd", 1, ""),
            execution("pwd", 0, "/work"),
          ),
        ),
      ],
      [ok(codexEvents("thread", "[]", denied, execution("pwd", 0, "/work")))],
      [ok(codexEvents("thread", "[]", denied, execution("cat add.py", 0, "")))],
      [ok(codexEvents("thread", "Looks good", denied)), ok(codexEvents("thread", "[]"))],
    ]) {
      const outcome = await review(createFakeReviewCommandRunner(events), "codex", "model");
      expect(outcome).toMatchObject({ ok: false, reason: expect.stringContaining("inspection") });
      expect(JSON.stringify(outcome)).not.toContain("private output");
    }
  });

  test("a successful inspection retry or a diff permits a clean review", async () => {
    for (const retry of [
      execution("cat add.py", 0, "source"),
      execution("show changes", 0, "diff --git a/foo b/foo\n@@ -1 +1 @@\n-old\n+new"),
    ]) {
      const runner = createFakeReviewCommandRunner([
        ok(codexEvents("thread", "[]", denied, retry)),
      ]);
      expect(await review(runner, "codex", "model")).toMatchObject({ ok: true, findings: [] });
    }
  });

  test("a failed command preserves actionable findings and terminal failures", async () => {
    const findings = [finding("P1", "Broken addition")];
    const runner = createFakeReviewCommandRunner([
      ok(codexEvents("thread", JSON.stringify(findings), denied)),
    ]);
    expect(await review(runner, "codex", "model")).toMatchObject({ ok: true, findings });
    const failed = { type: "turn.failed", error: { message: "interrupted" } };
    for (const result of [
      { ...failedRead, exitCode: 1, stderr: "interrupted" },
      ok(failedRead.stdout + "\n" + jsonl(failed)),
    ]) {
      expect(await review(createFakeReviewCommandRunner([result]), "codex", "model")).toMatchObject(
        {
          ok: false,
          reason: expect.stringContaining("interrupted"),
        },
      );
    }
  });

  test("Codex runs codex exec review without --output-schema and returns direct findings", async () => {
    const runner = createFakeReviewCommandRunner([
      ok(codexEvents("thread-codex", JSON.stringify([finding("P1", "The constant changed.")]))),
    ]);
    const outcome = await review(runner, "codex", "gpt-5-codex");
    expect(runner.calls).toHaveLength(1);
    const call = runner.calls[0]!;
    expect(call.argv).toEqual([
      "codex",
      "exec",
      "review",
      "--base",
      BASE,
      "--model",
      "gpt-5-codex",
      "--json",
    ]);
    expect(call.argv).not.toContain("--output-schema");
    expect(call.cwd).toBe(cwd);
    expect(outcome).toEqual({
      ok: true,
      producer: { session: "thread-codex", model: "gpt-5-codex", provider: "openai" },
      findings: [finding("P1", "The constant changed.")],
      usage: { tokens: { outputTokens: 5, totalTokens: 15 } },
    });
  });

  test("Claude runs /code-review base..head in plan mode and returns its structured findings", async () => {
    const runner = createFakeReviewCommandRunner([
      ok(
        claudeEvents("claude-session", "claude-sonnet-reported", {
          result: "Review done.",
          structured_output: [finding("P2", "The rename dropped a caller.")],
        }),
      ),
    ]);
    const outcome = await review(runner, "claude", "claude-sonnet");
    const call = runner.calls[0]!;
    expect(call.argv).toEqual([
      "claude",
      "-p",
      "--permission-mode",
      "plan",
      "--model",
      "claude-sonnet",
      "--output-format",
      "stream-json",
      "--verbose",
      "--json-schema",
      JSON.stringify(findingsJsonSchema()),
      "--settings",
      '{"disableAllHooks":true}',
      `/code-review medium --max-findings 5 ${BASE}..${HEAD}`,
    ]);
    expect(call.argv.at(-4)).toContain("P1: a reachable defect in changed code");
    expect(call.cwd).toBe(cwd);
    expect(outcome).toEqual({
      ok: true,
      producer: {
        session: "claude-session",
        model: "claude-sonnet-reported",
        provider: "anthropic",
      },
      findings: [finding("P2", "The rename dropped a caller.")],
    });
  });

  test("passes no bypass flag to either command", async () => {
    for (const agent of ["codex", "claude"] as const) {
      const runner = createFakeReviewCommandRunner([
        ok(agent === "codex" ? codexEvents("t", "[]") : claudeEvents("s", "m", { result: "[]" })),
      ]);
      const outcome = await review(runner, agent, "reviewer", {
        instructions: "Earlier round finding",
      });
      expect(outcome.ok).toBe(true);
      const argv = runner.calls[0]!.argv.join("\n");
      expect(argv).not.toContain("dangerously");
      expect(argv).not.toContain("bypass");
      expect(argv).toContain("Earlier round finding");
    }
  });

  test("formats Codex exec review prose via exec resume with --output-schema, then parses", async () => {
    const schemas: unknown[] = [];
    const runner = createFakeReviewCommandRunner(
      [
        ok(codexEvents("thread-1", "Review comment:\n- [P2] Dropped caller — src/a.ts:1")),
        ok(
          jsonl(
            {
              type: "item.completed",
              item: {
                type: "agent_message",
                text: JSON.stringify([finding("P2", "Dropped caller.")]),
              },
            },
            { type: "turn.completed" },
          ),
        ),
      ],
      (call) => {
        schemas.push(schemaOf(call));
      },
    );
    const outcome = await review(runner, "codex", "gpt-5-codex");
    expect(runner.calls).toHaveLength(2);
    expect(runner.calls[0]!.argv).not.toContain("--output-schema");
    expect(schemas[0]).toBeUndefined();
    const reask = runner.calls[1]!.argv;
    expect(reask.slice(0, 6)).toEqual([
      "codex",
      "exec",
      "resume",
      "thread-1",
      "--model",
      "gpt-5-codex",
    ]);
    expect(reask).toContain("--json");
    const schemaPath = reask[reask.indexOf("--output-schema") + 1]!;
    expect(schemas[1]).toEqual(findingsJsonSchema());
    expect(JSON.stringify(schemas[1])).toContain("P1: a reachable defect in changed code");
    expect(path.dirname(schemaPath).startsWith(cwd)).toBe(false);
    expect(existsSync(schemaPath)).toBe(false);
    const prompt = reask.at(-1)!;
    expect(prompt).toContain(
      "Convert only the findings from your review above into the required JSON format.",
    );
    expect(prompt).toContain("Do not run commands, inspect files, re-review the change");
    expect(prompt).toContain("severity: P0, P1, P2, or P3");
    expect(runner.calls[1]!.cwd).toBe(runner.calls[0]!.cwd);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.producer.session).toBe("thread-1");
    expect(outcome.findings).toEqual([finding("P2", "Dropped caller.")]);
    expect(outcome.usage).toBeUndefined();
  });

  test("re-asks once in the same Claude session, then parses", async () => {
    const runner = createFakeReviewCommandRunner([
      ok(
        claudeEvents("claude-1", "claude-model", {
          result: "No issues found.",
          usage: {
            input_tokens: 10,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 200,
            output_tokens: 5,
          },
          total_cost_usd: 0.125,
        }),
      ),
      ok(
        claudeEvents("claude-1", "claude-model", {
          result: "[]",
          usage: {
            input_tokens: 20,
            cache_read_input_tokens: 200,
            cache_creation_input_tokens: 0,
            output_tokens: 6,
          },
          total_cost_usd: 0.25,
        }),
      ),
    ]);
    const outcome = await review(runner, "claude", "claude-model");
    expect(runner.calls).toHaveLength(2);
    expect(runner.calls[1]!.argv.slice(0, 4)).toEqual(["claude", "-p", "--resume", "claude-1"]);
    expect(runner.calls[1]!.argv).toContain("--json-schema");
    expect(runner.calls[1]!.argv).toContain('{"disableAllHooks":true}');
    expect(runner.calls[1]!.argv.at(-1)).toContain(
      "Reply with a JSON object containing the findings array",
    );
    expect(outcome).toEqual({
      ok: true,
      producer: { session: "claude-1", model: "claude-model", provider: "anthropic" },
      findings: [],
      usage: {
        tokens: {
          inputTokens: 30,
          cachedReadTokens: 200,
          cachedWriteTokens: 200,
          outputTokens: 11,
          totalTokens: 441,
        },
        cost: { amount: 0.375, currency: "USD" },
      },
    });
  });

  test("fails when the re-ask still does not parse", async () => {
    const runner = createFakeReviewCommandRunner([
      ok(codexEvents("review-1", "Looks good.")),
      ok(codexEvents("review-1", JSON.stringify([{ ...finding("P1", "changed"), extra: true }]))),
    ]);
    const outcome = await review(runner, "codex", "codex-configured");
    expect(runner.calls).toHaveLength(2);
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.producer).toEqual({
      session: "review-1",
      model: "codex-configured",
      provider: "openai",
    });
    expect("findings" in outcome).toBe(false);
    expect(outcome.reason.length).toBeGreaterThan(0);
  });

  test("fails without a re-ask when the unparsable reply reported no session", async () => {
    const runner = createFakeReviewCommandRunner([
      ok(
        jsonl(
          { type: "item.completed", item: { type: "agent_message", text: "Looks good." } },
          { type: "turn.completed" },
        ),
      ),
    ]);
    const outcome = await review(runner, "codex", "m");
    expect(runner.calls).toHaveLength(1);
    expect(outcome.ok).toBe(false);
    expect(outcome.ok ? "" : outcome.reason).toContain("no session to re-ask");
  });

  test("a non-zero exit fails and invents no findings", async () => {
    for (const agent of ["codex", "claude"] as const) {
      const runner = createFakeReviewCommandRunner([
        {
          exitCode: 1,
          stdout: agent === "codex" ? codexEvents("t-fail", "[]") : "",
          stderr: "Input exceeds the maximum length\n",
        },
      ]);
      const outcome = await review(runner, agent, "reviewer");
      expect(runner.calls).toHaveLength(1);
      expect(outcome.ok).toBe(false);
      if (outcome.ok) continue;
      expect("findings" in outcome).toBe(false);
      expect(outcome.reason).toContain("exited 1");
      expect(outcome.reason).toContain("Input exceeds the maximum length");
    }
  });

  test("a command that did not start or timed out fails", async () => {
    const runner = createFakeReviewCommandRunner([
      { exitCode: null, stdout: "", stderr: "", timedOut: true },
    ]);
    const outcome = await review(runner, "codex", "m");
    expect(outcome.ok).toBe(false);
    expect(outcome.ok ? "" : outcome.reason).toContain("timed out");
  });

  test("a failed Claude result fails", async () => {
    const runner = createFakeReviewCommandRunner([
      ok(
        jsonl({
          type: "result",
          subtype: "error_max_turns",
          is_error: true,
          session_id: "s",
        }),
      ),
    ]);
    const outcome = await review(runner, "claude", "m");
    expect(runner.calls).toHaveLength(1);
    expect(outcome.ok).toBe(false);
    expect(outcome.ok ? "" : outcome.reason).toContain("error_max_turns");
  });

  test("output that is empty, cut off or not from the agent never counts as no findings", async () => {
    const codex = codexEvents("thread-1", "[]").split("\n");
    const claude = claudeEvents("session-1", "m", { result: "[]" }).split("\n");
    for (const [agent, lines] of [
      ["codex", codex],
      ["claude", claude],
    ] as const) {
      expect(
        (await review(createFakeReviewCommandRunner([ok(lines.join("\n"))]), agent, "m")).ok,
      ).toBe(true);
      for (const stdout of [
        "",
        "[]",
        '{"type":"unknown","result":"[]"}',
        lines.slice(0, -1).join("\n"),
        lines.join("\n").slice(0, -5),
      ]) {
        const outcome = await review(createFakeReviewCommandRunner([ok(stdout)]), agent, "m");
        expect(outcome.ok ? "" : outcome.reason).toContain("ended before its review was complete");
      }
    }
  });

  test("a runner that throws fails with its message and a blank producer", async () => {
    const runner: ReviewCommandRunner = {
      run: () => Promise.reject(new Error("spawn exploded")),
    };
    const outcome = await review(runner, "codex", "m");
    expect(outcome).toEqual({
      ok: false,
      producer: { session: "", model: "m", provider: "openai" },
      reason: "spawn exploded",
    });
  });

  test("rejects a base that is not a commit id before starting a command", async () => {
    const runner = createFakeReviewCommandRunner([]);
    const outcome = await review(runner, "codex", "m", { base: "--help" });
    expect(outcome.ok).toBe(false);
    expect(runner.calls).toHaveLength(0);
  });
});

describe("review command argv", () => {
  const base = BASE;
  const head = HEAD;
  const review = (agent: "codex" | "claude", effort?: string) =>
    reviewArgv({
      agent,
      model: "m",
      ...(effort !== undefined ? { effort } : {}),
      base,
      head,
      schemaPath: "/tmp/schema.json",
      schema: "{}",
    });
  const reask = (agent: "codex" | "claude", effort?: string) =>
    reaskArgv({
      agent,
      model: "m",
      ...(effort !== undefined ? { effort } : {}),
      session: "s",
      schemaPath: "/tmp/schema.json",
      schema: "{}",
      prompt: "Reply again.",
    });

  test("Claude's /code-review states the profile's level and five findings", () => {
    for (const level of ["low", "medium", "high", "xhigh", "max"]) {
      expect(review("claude", level).at(-1)).toBe(
        `/code-review ${level} --max-findings 5 ${base}..${head}`,
      );
    }
  });

  test("Claude's /code-review runs at medium without an effort and refuses an unknown one", () => {
    expect(review("claude", undefined).at(-1)).toBe(
      `/code-review medium --max-findings 5 ${base}..${head}`,
    );
    for (const effort of ["minimal", "HIGH", "ultra"])
      expect(() => review("claude", effort)).toThrow(`does not offer the effort ${effort}`);
  });

  test("Claude's re-ask resumes with the prompt alone, not a second review", () => {
    for (const effort of [undefined, "high"]) {
      const argv = reask("claude", effort);
      expect(argv.slice(0, 4)).toEqual(["claude", "-p", "--resume", "s"]);
      expect(argv.at(-1)).toBe("Reply again.");
      expect(argv.join(" ")).not.toContain("/code-review");
    }
  });

  test("Codex gets model_reasoning_effort only when an effort is set", () => {
    expect(review("codex", "high")).toEqual([
      "codex",
      "exec",
      "review",
      "--base",
      base,
      "--model",
      "m",
      "-c",
      "model_reasoning_effort=high",
      "--json",
    ]);
    expect(reask("codex", "low")).toEqual([
      "codex",
      "exec",
      "resume",
      "s",
      "--model",
      "m",
      "-c",
      "model_reasoning_effort=low",
      "--json",
      "--output-schema",
      "/tmp/schema.json",
      "Reply again.",
    ]);
    for (const argv of [review("codex"), reask("codex")]) {
      expect(argv).not.toContain("-c");
      expect(argv.join(" ")).not.toContain("model_reasoning_effort");
    }
  });
});

describe("review command runner", () => {
  test("captures stdout, stderr, and the exit code in the given directory", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "paws-review-runner-"));
    try {
      const result = await createReviewCommandRunner().run({
        argv: ["sh", "-c", "pwd; echo err >&2; exit 3"],
        cwd: dir,
      });
      expect(result.exitCode).toBe(3);
      expect(result.stdout.trim().endsWith(path.basename(dir))).toBe(true);
      expect(result.stderr.trim()).toBe("err");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("stops a command at its timeout", async () => {
    const result = await createReviewCommandRunner({ timeoutMs: 50 }).run({
      argv: ["sleep", "5"],
      cwd: tmpdir(),
    });
    expect(result).toMatchObject({ exitCode: null, timedOut: true });
  });

  test("reports a command that does not start", async () => {
    const result = await createReviewCommandRunner().run({
      argv: ["paws-no-such-review-command"],
      cwd: tmpdir(),
    });
    expect(result.exitCode).toBeNull();
    expect(result.timedOut).toBeUndefined();
  });
});

function schemaOf(call: ReviewCommandRequest): unknown {
  const schemaFlag = call.argv.indexOf("--output-schema");
  return schemaFlag === -1
    ? undefined
    : (JSON.parse(readFileSync(call.argv[schemaFlag + 1]!, "utf8")) as unknown);
}

test("an unconfirmed review exit survives an unwritable schema directory", async () => {
  let directory: string | undefined;
  const runner = createFakeReviewCommandRunner(
    [ok(codexEvents("thread", "wrong format"))],
    async ({ argv }) => {
      const index = argv.indexOf("--output-schema");
      if (index < 0) return;
      directory = path.dirname(argv[index + 1]!);
      await chmod(directory, 0o500);
      throw new AgentExitUnconfirmed();
    },
  );
  try {
    await expect(
      runReviewCommand(runner, {
        agent: reviewer("codex"),
        model: "model",
        base: BASE,
        head: HEAD,
        cwd: tmpdir(),
      }),
    ).rejects.toBeInstanceOf(AgentExitUnconfirmed);
    expect(directory).toBeDefined();
  } finally {
    if (directory && existsSync(directory)) {
      await chmod(directory, 0o700);
      await rm(directory, { recursive: true });
    }
  }
});

test("an unreadable match is asked for once in the same session and preserves valid findings", async () => {
  const acceptance = { hash: "d".repeat(64), scenarios: [{ id: "scenario-1", text: "Retry" }] };
  const report = finding("P1", "Fix me");
  const runner = createFakeReviewCommandRunner([
    ok(codexEvents("thread-1", JSON.stringify({ findings: [report], issueMatch: {} }))),
    ok(codexEvents("thread-1", JSON.stringify({ findings: [], issueMatch: "invalid" }))),
  ]);
  const result = await runReviewCommand(runner, {
    agent: reviewer("codex"),
    model: "test",
    base: BASE,
    head: HEAD,
    cwd: tmpdir(),
    acceptance,
  });
  expect(runner.calls).toHaveLength(2);
  expect(runner.calls[1]?.argv).toContain("thread-1");
  expect(runner.calls[1]?.argv.at(-1)).toContain("issueMatch");
  expect(result).toMatchObject({
    ok: true,
    findings: [report],
    issueMatch: { hash: acceptance.hash, points: [], notAskedFor: [], notChecked: 1 },
  });
});

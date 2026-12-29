import { describe, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { runCloseoutGate } from "./run";
import type { Reviewer } from "./reviewer";
import type { CloseoutBypass } from "./bypass";
import type {
  CloseoutCommandPort,
  CloseoutProgressStep,
  Finding,
  VerifyStages,
} from "../closeout-spec";

const exec = promisify(execFile);
const TASK = "PAS-4707";

const command = (id: string, extra = "") =>
  `  - { id: ${id}, kind: command, gate: beforePR, exec: ["${id}"], timeoutSeconds: 30${extra} }`;
const plugin = (id: string, extra = "") =>
  `  - { id: ${id}, kind: flow, gate: beforePR, config: {}${extra} }`;
const review = (id: string, extra = "") =>
  `  - { id: ${id}, kind: review, gate: beforePR, skill: .agents/skills/review/SKILL.md, independence: { differentSession: true, differentModel: true }, failOn: P2${extra} }`;

const P2: Finding = {
  severity: "P2",
  location: "src/a.ts:1",
  explanation: "the value is never read",
  evidence: "src/a.ts:1 assigns it",
};

type Scenario = {
  failing?: string[];
  findings?: Finding[];
  bypass?: string[];
  verdicts?: Record<string, "pass" | "blocked">;
  top?: string;
};

async function scenario(items: string[], options: Scenario = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "paws-after-"));
  const bare = path.join(root, "origin.git");
  const dir = path.join(root, "repo");
  const pawsHome = path.join(root, "paws");
  const git = (...args: string[]) => exec("git", ["-C", dir, ...args]);
  const events: string[] = [];
  const steps = new Map<string, CloseoutProgressStep>();
  const commandRunner: CloseoutCommandPort = {
    async runLogged(request) {
      events.push(`${request.itemId}`);
      await Promise.resolve();
      return {
        argv: request.argv,
        exitCode: options.failing?.includes(request.itemId ?? "") ? 1 : 0,
        timedOut: false,
        dirty: false,
        headMoved: false,
        durationMs: 1,
        truncated: false,
        artifacts: [],
      };
    },
  };
  const verifyStages: VerifyStages = {
    async resolve(_stage, _config, checkId) {
      return {
        displayName: "Flow",
        implementationVersion: "1",
        inputDigests: { scenario: "one" },
        async run() {
          events.push(checkId);
          return options.verdicts?.[checkId] === "blocked"
            ? { kind: "blocked", reason: "the test server is down" }
            : { kind: "pass", evidence: [] };
        },
      };
    },
  };
  const reviewer: Reviewer = {
    async review() {
      events.push("review");
      return {
        session: "review-session",
        model: "codex",
        provider: "openai",
        findings: options.findings ?? [],
      };
    },
  };
  try {
    await mkdir(pawsHome);
    await exec("git", ["init", "--bare", "-b", "main", bare]);
    await exec("git", ["clone", bare, dir]);
    await git("config", "user.email", "paws-test@example.com");
    await git("config", "user.name", "Paws Test");
    await git("config", "commit.gpgsign", "false");
    await mkdir(path.join(dir, ".agents/skills/review"), { recursive: true });
    await writeFile(
      path.join(dir, ".agents/closeout.yaml"),
      ['specVersion: "0.1"', ...(options.top ? [options.top] : []), "items:", ...items, ""].join(
        "\n",
      ),
    );
    await writeFile(path.join(dir, ".agents/skills/review/SKILL.md"), "# Review\n");
    await git("add", ".");
    await git("commit", "-m", "init");
    await git("push", "origin", "HEAD:main");
    const base = (await git("rev-parse", "HEAD")).stdout.trim();
    await mkdir(path.join(dir, "src"));
    await writeFile(path.join(dir, "src/a.ts"), "export const unused = 1;\n");
    await git("add", ".");
    await git("commit", "-m", "task");
    const head = (await git("rev-parse", "HEAD")).stdout.trim();
    const gate = (bypasses: CloseoutBypass[] = []) =>
      runCloseoutGate({
        worktree: dir,
        taskId: TASK,
        base,
        head,
        candidate: { session: "agent-session", model: "claude", provider: "anthropic" },
        pawsHome,
        reviewer,
        commandRunner,
        verifyStages,
        progress: {
          async begin() {},
          async step(_identity, step) {
            steps.set(step.id, step);
          },
          async output() {},
          async finish() {},
        },
        bypasses,
      });
    let result = await gate();
    if (options.bypass) {
      events.length = 0;
      result = await gate([
        {
          questionId: "question",
          taskId: TASK,
          base,
          head,
          policyDigest: result.decision?.policy.digest ?? "",
          checkIds: options.bypass,
          actor: "linear-user",
          reason: "known flaky",
        },
      ]);
    }
    const rows = Object.fromEntries(
      (result.decision?.items ?? []).map((item) => [item.id, [item.state, item.message]]),
    );
    return { result, events, steps, rows };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

describe("after", () => {
  test("a plugin check waits for a failed command, and nothing of it runs", async () => {
    const { result, events, rows } = await scenario(
      [command("test"), plugin("black-box-verifier", ", after: [test]")],
      { failing: ["test"] },
    );
    expect(events).toEqual(["test"]);
    expect(rows["black-box-verifier"]).toEqual(["waiting", "waiting for test"]);
    expect(result.decision?.decision).toBe("rejected");
  });

  test("plugin checks and commands run in the order of the file", async () => {
    const { result, events } = await scenario([command("lint"), plugin("flow"), command("test")]);
    expect(events).toEqual(["lint", "flow", "test"]);
    expect(result.outcome).toBe("accepted");
  });

  test("a command moves behind the plugin check that it names", async () => {
    const { result, events } = await scenario([
      command("report", ", after: [flow]"),
      command("test"),
      plugin("flow", ", after: [test]"),
    ]);
    expect(events).toEqual(["test", "flow", "report"]);
    expect(result.outcome).toBe("accepted");
  });

  test("parallel commands still wait for the check they name", async () => {
    const { result, events, rows, steps } = await scenario(
      [
        command("build", ", parallel: true"),
        command("smoke", ", parallel: true, after: [build]"),
        command("lint", ", parallel: true"),
      ],
      { failing: ["build"] },
    );
    expect(events.sort()).toEqual(["build", "lint"]);
    expect(rows.smoke).toEqual(["waiting", "waiting for build"]);
    expect(steps.get("smoke")).toMatchObject({ state: "skipped", detail: "waiting for build" });
    expect(result.decision?.decision).toBe("rejected");
  });

  test("a check behind a waiting check waits too", async () => {
    const { rows, events } = await scenario(
      [command("a"), command("b", ", after: [a]"), plugin("c", ", after: [b]")],
      { failing: ["a"] },
    );
    expect(events).toEqual(["a"]);
    expect(rows.b).toEqual(["waiting", "waiting for a"]);
    expect(rows.c).toEqual(["waiting", "waiting for b"]);
  });

  test("a check that is skipped for these files holds nothing back", async () => {
    const { result, events } = await scenario([
      command("docs", ', paths: ["docs/**"]'),
      command("test", ", after: [docs]"),
    ]);
    expect(events).toEqual(["test"]);
    expect(result.outcome).toBe("accepted");
  });

  test("a plugin check that could not finish keeps its reason and holds the next one", async () => {
    const { result, rows } = await scenario([plugin("flow"), command("test", ", after: [flow]")], {
      verdicts: { flow: "blocked" },
    });
    expect(rows.flow).toEqual(["invalid", "the test server is down"]);
    expect(rows.test).toEqual(["waiting", "waiting for flow"]);
    expect(result.outcome).toBe("blocked");
  });

  test("a review starts only after the command it names, also when it is parallel", async () => {
    const { result, events } = await scenario([
      review("review", ", parallel: true, after: [test]"),
      command("test"),
    ]);
    expect(events).toEqual(["test", "review"]);
    expect(result.outcome).toBe("accepted");
    const failed = await scenario([review("review", ", after: [test]"), command("test")], {
      failing: ["test"],
    });
    expect(failed.events).toEqual(["test"]);
    expect(failed.rows.review).toEqual(["waiting", "waiting for test"]);
  });

  test("a passed review frees the checks behind it, one after the other", async () => {
    const items = [
      command("lint"),
      review("review"),
      command("slow", ", after: [review]"),
      plugin("flow", ", after: [slow]"),
    ];
    const { result, events } = await scenario(items);
    expect(events).toEqual(["lint", "review", "slow", "flow"]);
    expect(result.outcome).toBe("accepted");
    const found = await scenario(items, { findings: [P2] });
    expect(found.events).toEqual(["lint", "review"]);
    expect(found.rows.slow).toEqual(["waiting", "waiting for review"]);
    expect(found.result.decision?.decision).toBe("rejected");
  });

  test("an approved bypass frees the checks behind the failed one", async () => {
    const { result, events, rows } = await scenario(
      [command("test"), command("smoke", ", after: [test]")],
      { failing: ["test"], bypass: ["test"] },
    );
    expect(events).toContain("smoke");
    expect(rows.smoke?.[0]).toBe("passed");
    expect(result.outcome).toBe("accepted");
  });

  test("with review_first a fast check behind a slow one runs with the slow checks", async () => {
    const { result, events } = await scenario(
      [
        command("quick", ", fast: true, after: [slow]"),
        command("lint", ", fast: true"),
        command("slow"),
        plugin("flow"),
        review("review"),
      ],
      { top: "review_first: {}" },
    );
    expect(events.slice(0, 2).sort()).toEqual(["lint", "review"]);
    expect(events.slice(2)).toEqual(["slow", "quick", "flow"]);
    expect(result.outcome).toBe("accepted");
  });
});

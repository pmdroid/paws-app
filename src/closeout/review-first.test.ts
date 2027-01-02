import { describe, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { runCloseoutGate } from "./run";
import type { Reviewer } from "./reviewer";
import type { CloseoutBypass } from "./bypass";
import type { CloseoutCommandPort, CloseoutProgressStep, Finding } from "../closeout-spec";

const exec = promisify(execFile);
const TASK = "PAS-4059";
const DEFERRED = "Runs after the reviews and fast checks pass";

const POLICY = (reviewFirst: boolean) =>
  [
    'specVersion: "0.1"',
    ...(reviewFirst ? ["review_first: {}"] : []),
    "items:",
    "  - id: lint",
    "    kind: command",
    "    gate: beforePR",
    '    exec: ["lint"]',
    "    timeoutSeconds: 30",
    "    fast: true",
    "  - id: slow",
    "    kind: command",
    "    gate: beforePR",
    '    exec: ["slow"]',
    "    timeoutSeconds: 30",
    "  - id: review",
    "    kind: review",
    "    gate: beforePR",
    "    skill: .agents/skills/review/SKILL.md",
    "    independence: { differentSession: true, differentModel: true }",
    "    failOn: P2",
    "",
  ].join("\n");

const P2: Finding = {
  severity: "P2",
  location: "src/a.ts:1",
  explanation: "the value is never read",
  evidence: "src/a.ts:1 assigns it",
};

type Scenario = {
  reviewFirst?: boolean;
  findings?: Finding[];
  failing?: string[];
  bypass?: string[];
};

async function scenario({ reviewFirst = true, findings = [], failing = [], bypass }: Scenario) {
  const root = await mkdtemp(path.join(tmpdir(), "paws-review-first-"));
  const bare = path.join(root, "origin.git");
  const dir = path.join(root, "repo");
  const pawsHome = path.join(root, "paws");
  const git = (...args: string[]) => exec("git", ["-C", dir, ...args]);
  await mkdir(pawsHome);
  await exec("git", ["init", "--bare", "-b", "main", bare]);
  await exec("git", ["clone", bare, dir]);
  await git("config", "user.email", "paws-test@example.com");
  await git("config", "user.name", "Paws Test");
  await git("config", "commit.gpgsign", "false");
  await mkdir(path.join(dir, ".agents/skills/review"), { recursive: true });
  await writeFile(path.join(dir, ".agents/closeout.yaml"), POLICY(reviewFirst));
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
  const events: string[] = [];
  const steps = new Map<string, CloseoutProgressStep>();
  const commandRunner: CloseoutCommandPort = {
    async runLogged(request) {
      events.push(`${request.itemId}`);
      await Promise.resolve();
      events.push(`${request.itemId}:done`);
      return {
        argv: request.argv,
        exitCode: failing.includes(request.itemId ?? "") ? 1 : 0,
        timedOut: false,
        dirty: false,
        headMoved: false,
        durationMs: 1,
        truncated: false,
        artifacts: [],
      };
    },
  };
  const reviewer: Reviewer = {
    async review() {
      events.push("review");
      await Promise.resolve();
      events.push("review:done");
      return { session: "review-session", model: "codex", provider: "openai", findings };
    },
  };
  try {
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
    const first = await gate();
    if (!bypass) return { result: first, events, steps };
    events.length = 0;
    const result = await gate([
      {
        questionId: "question",
        taskId: TASK,
        base,
        head,
        policyDigest: first.decision?.policy.digest ?? "",
        checkIds: bypass,
        actor: "linear-user",
        reason: "known flaky",
        at: 1,
      },
    ]);
    return { result, events, steps };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const ran = (events: readonly string[]) => events.filter((event) => !event.includes(":"));

describe("review_first", () => {
  test("a blocking finding returns before the slow check runs", async () => {
    const { result, events, steps } = await scenario({ findings: [P2] });
    expect(result.decision?.decision).toBe("rejected");
    expect(ran(events).sort()).toEqual(["lint", "review"]);
    expect(steps.get("slow")).toMatchObject({ state: "skipped", detail: DEFERRED });
    expect(result.decision?.items.find((item) => item.id === "slow")).toMatchObject({
      state: "skipped",
      message: DEFERRED,
    });
  });

  test("a failed fast check with a clean review never runs the slow check", async () => {
    const { result, events } = await scenario({ failing: ["lint"] });
    expect(result.decision?.decision).toBe("rejected");
    expect(result.decision?.items.find((item) => item.id === "lint")?.state).toBe("failed");
    expect(events).not.toContain("slow");
  });

  test("a clean review and passing fast checks run the slow check last, once each", async () => {
    const { result, events } = await scenario({});
    expect(result.outcome).toBe("accepted");
    expect(ran(events).filter((event) => event === "lint")).toHaveLength(1);
    expect(events.indexOf("slow")).toBeGreaterThan(events.indexOf("review:done"));
    expect(events.indexOf("slow")).toBeGreaterThan(events.indexOf("lint:done"));
  });

  test("a finding and a failed fast check come back in one handoff", async () => {
    const { result, events } = await scenario({ findings: [P2], failing: ["lint"] });
    expect(result.decision?.decision).toBe("rejected");
    expect(events).not.toContain("slow");
    expect(result.handoff).toContain("lint");
    expect(result.handoff).toContain("the value is never read");
  });

  test("a bypassed fast check failure still needs the slow check", async () => {
    const { result, events } = await scenario({ failing: ["lint", "slow"], bypass: ["lint"] });
    expect(ran(events)).toContain("slow");
    expect(result.outcome).not.toBe("accepted");
    expect(result.decision?.items.find((item) => item.id === "slow")?.state).toBe("failed");
  });

  test("without review_first every command runs before the sequential review", async () => {
    const { result, events } = await scenario({ reviewFirst: false, findings: [P2] });
    expect(result.decision?.decision).toBe("rejected");
    expect(ran(events)).toEqual(["lint", "slow", "review"]);
  });
});

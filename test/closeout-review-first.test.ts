import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "bun:test";
import { runCloseoutGate } from "../src/closeout";
import type { CloseoutBypass, RulecheckEvaluation } from "../src/closeout";
import type { CloseoutProgressStep, Finding, LoggedCommandRequest } from "../src/closeout-spec";

const skill = ".agents/skills/review/SKILL.md";
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(reviewFirst: boolean, preview = false) {
  const root = mkdtempSync(join(tmpdir(), "paws-review-first-"));
  roots.push(root);
  const repo = join(root, "repo");
  const origin = join(root, "origin.git");
  const git = (...args: string[]) =>
    execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "--bare", "-b", "main", origin);
  git("clone", origin, repo);
  git("-C", repo, "config", "user.name", "Review First");
  git("-C", repo, "config", "user.email", "review-first@example.invalid");
  git("-C", repo, "config", "commit.gpgsign", "false");
  mkdirSync(join(repo, ".agents/skills/review"), { recursive: true });
  writeFileSync(join(repo, skill), "Review this fixture.");
  const command = (id: string, fast: boolean) => ({
    id,
    kind: "command",
    gate: "beforePR",
    exec: ["true", id],
    timeoutSeconds: 30,
    ...(fast ? { fast: true } : {}),
  });
  const policy = {
    specVersion: "0.1",
    ...(reviewFirst ? { review_first: {} } : {}),
    items: [
      command("lint", true),
      command("slow", false),
      {
        id: "review",
        kind: "review",
        gate: "beforePR",
        skill,
        independence: { differentSession: true, differentModel: true },
        failOn: "P2",
      },
      ...(preview ? [{ id: "preview", kind: "preview", gate: "beforePR", approval: "human" }] : []),
    ],
  };
  writeFileSync(join(repo, ".agents/closeout.yaml"), JSON.stringify(policy));
  writeFileSync(join(repo, "src.ts"), "export const value = 1;\n");
  git("-C", repo, "add", ".");
  git("-C", repo, "commit", "-m", "base");
  git("-C", repo, "push", "origin", "HEAD:main");
  const base = git("-C", repo, "rev-parse", "HEAD");
  writeFileSync(join(repo, "src.ts"), "export const value = 2;\n");
  git("-C", repo, "commit", "-am", "task");
  return { root, repo, base, head: git("-C", repo, "rev-parse", "HEAD") };
}

async function gate(
  reviewFirst: boolean,
  outcome: { findings?: Finding[]; failing?: string[] } = {},
  fx = fixture(reviewFirst),
  bypasses: CloseoutBypass[] = [],
  rulecheckLater?: Promise<RulecheckEvaluation>,
) {
  const events: string[] = [];
  const reviewAtSlow: (string | undefined)[] = [];
  const steps = new Map<string, CloseoutProgressStep>();
  const result = await runCloseoutGate({
    worktree: fx.repo,
    taskId: "PAS-4059",
    base: fx.base,
    head: fx.head,
    candidate: { session: "implementer", model: "implementer", provider: "fixture" },
    pawsHome: join(fx.root, "paws"),
    bypasses,
    ...(rulecheckLater ? { rulecheckLater } : {}),
    progress: {
      async begin() {},
      async step(_identity, step) {
        steps.set(step.id, step);
      },
      async output() {},
      async finish() {},
    },
    commandRunner: {
      async runLogged(request: LoggedCommandRequest) {
        const id = request.itemId ?? "";
        if (id === "slow") reviewAtSlow.push(steps.get("review")?.state);
        events.push(`${id}:${(request.excluded ?? []).join(",")}`);
        await Promise.resolve();
        events.push(`${id} done`);
        return {
          argv: request.argv,
          exitCode: outcome.failing?.includes(id) ? 1 : 0,
          timedOut: false,
          dirty: false,
          headMoved: false,
          durationMs: 1,
          truncated: false,
          artifacts: [],
        };
      },
    },
    reviewer: {
      async review() {
        events.push("review");
        await Promise.resolve();
        events.push("review done");
        return {
          session: "reviewer",
          model: "reviewer",
          provider: "fixture",
          findings: outcome.findings ?? [],
        };
      },
    },
  });
  return { result, events, steps, fx, reviewAtSlow };
}

const p2: Finding = {
  location: "src.ts:1",
  severity: "P2",
  explanation: "The value changed without a reason",
  evidence: "src.ts line 1",
};

test("a P2 finding with review_first runs only the fast check and holds the slow one back", async () => {
  const { result, events, steps } = await gate(true, { findings: [p2] });
  expect(result.outcome, result.summary).toBe("exhausted");
  expect(result.decision?.decision).toBe("rejected");
  expect(events.filter((event) => !event.endsWith(" done"))).toEqual(["review", "lint:slow"]);
  expect(steps.get("slow")).toMatchObject({
    state: "skipped",
    detail: "Runs after the reviews and fast checks pass",
  });
  expect(result.decision?.items.find((item) => item.id === "slow")?.state).toBe("skipped");
});

test("a failing fast check under a clean review never runs the slow check", async () => {
  const { result, events } = await gate(true, { failing: ["lint"] });
  expect(result.decision?.decision).toBe("rejected");
  expect(result.decision?.items.find((item) => item.id === "lint")?.state).toBe("failed");
  expect(events.some((event) => event.startsWith("slow"))).toBe(false);
});

test("the slow check runs once the review and the fast check passed, and the head is accepted", async () => {
  const { result, events, steps, reviewAtSlow } = await gate(true);
  expect(result.outcome, result.summary).toBe("accepted");
  expect(reviewAtSlow).toEqual(["passed"]);
  expect(events.filter((event) => event.startsWith("lint:"))).toHaveLength(1);
  expect(events.indexOf("slow:lint")).toBeGreaterThan(events.indexOf("review done"));
  expect(events.indexOf("slow:lint")).toBeGreaterThan(events.indexOf("lint done"));
  expect(steps.get("lint")?.state).toBe("passed");
  expect(steps.get("slow")?.state).toBe("passed");
});

test("a P2 finding and a failed fast check come back in one handoff", async () => {
  const { result, events } = await gate(true, { findings: [p2], failing: ["lint"] });
  expect(result.decision?.decision).toBe("rejected");
  expect(result.handoff).toContain("lint");
  expect(result.handoff).toContain("src.ts:1");
  expect(events.some((event) => event.startsWith("slow"))).toBe(false);
});

test("without review_first every command runs before the review", async () => {
  const { result, events } = await gate(false, { findings: [p2] });
  expect(result.decision?.decision).toBe("rejected");
  expect(events).toEqual(["lint:", "lint done", "slow:", "slow done", "review", "review done"]);
});

test("a bypass for the failed fast check runs the held-back check instead of waiving it", async () => {
  const first = await gate(true, { failing: ["lint"] });
  expect(first.events.some((event) => event.startsWith("slow"))).toBe(false);
  const approval = (fx: { base: string; head: string }): CloseoutBypass => ({
    questionId: "question",
    taskId: "PAS-4059",
    base: fx.base,
    head: fx.head,
    policyDigest: first.result.decision?.policy.digest ?? "",
    checkIds: ["lint"],
    actor: "person",
    reason: "lint is broken on main",
  });
  const second = await gate(true, { failing: ["lint"] }, first.fx, [approval(first.fx)]);
  expect(second.events).toContain("slow:lint");
  expect(second.result.outcome, second.result.summary).toBe("accepted");
});

test("a deferred Rulecheck lets the review start first and its findings join the handoff", async () => {
  let ruled!: (check: RulecheckEvaluation) => void;
  const later = new Promise<RulecheckEvaluation>((resolve) => (ruled = resolve));
  const fx = fixture(true);
  const pending = gate(true, {}, fx, [], later);
  const finding = { path: "src.ts", line: 1, column: 1, ruleId: "no-change", remediation: "Undo" };
  ruled({
    outcome: "findings",
    findings: [finding],
    version: "1",
    stderrTail: "",
    mode: "enforce",
  });
  const { result, events } = await pending;
  expect(events).toContain("review done");
  expect(result.decision?.decision).toBe("rejected");
  expect(result.handoff).toContain("[no-change]");
  expect(events.some((event) => event.startsWith("slow"))).toBe(false);
});

test("a preview waiting for a person does not hold back the slow check", async () => {
  const { result, events } = await gate(true, {}, fixture(true, true));
  expect(events).toContain("slow:lint");
  expect(result.outcome).not.toBe("accepted");
  expect(result.decision?.items.find((item) => item.id === "slow")?.state).toBe("passed");
});

test("a pending preview still lets a failed fast check and a finding come back in one handoff", async () => {
  const { result } = await gate(true, { findings: [p2], failing: ["lint"] }, fixture(true, true));
  expect(result.decision?.decision).toBe("rejected");
  expect(result.handoff).toContain("lint");
  expect(result.handoff).toContain("src.ts:1");
});

test("a bypass cannot waive a deferred Rulecheck that has no verdict", async () => {
  const first = await gate(true, {}, fixture(true, true));
  const fx = first.fx;
  const unjudged = Promise.resolve<RulecheckEvaluation>({
    outcome: "unjudged",
    findings: [],
    version: null,
    stderrTail: "",
    reason: "runner gone",
    mode: "enforce",
  });
  const bypass: CloseoutBypass = {
    questionId: "question",
    taskId: "PAS-4059",
    base: fx.base,
    head: fx.head,
    policyDigest: first.result.decision?.policy.digest ?? "",
    checkIds: ["preview"],
    actor: "person",
    reason: "the preview was checked by hand",
  };
  const second = await gate(true, {}, fx, [bypass], unjudged);
  expect(second.result.outcome).not.toBe("accepted");
  expect(second.result.decision?.items.find((item) => item.id === "rulecheck")?.state).toBe(
    "missing",
  );
});

import { describe, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { CloseoutWaiting } from "../src/core";
import { runCloseoutGate } from "../src/closeout/run";
import { loggedSessionCloseout } from "../src/closeout/session-report";
import { incompleteReport } from "../src/loop/incomplete-report";
import type { Reviewer } from "../src/closeout/reviewer";
import type { CloseoutBypass } from "../src/closeout/bypass";
import { checkoutPolicyFiles, createCloseoutSession } from "../src/closeout-spec";
import type {
  CloseoutCommandPort,
  CloseoutProgressStep,
  Finding,
  VerifyStages,
} from "../src/closeout-spec";
import { memoryReceipts } from "./verify-receipts";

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
  config?: string;
  remote?: boolean;
  // Why: What fails in one more gate at the same commit, without and with the bypass.
  retry?: string[];
  bypassRetry?: string[];
  laterCi?: string[];
  // Why: A set of commands is an execution. Closeout stops for it the first time, and starts over when it ended.
  waits?: boolean;
  reviews?(id: string): void;
};

async function scenario(items: string[], options: Scenario = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "paws-after-"));
  const bare = path.join(root, "origin.git");
  const dir = path.join(root, "repo");
  const pawsHome = path.join(root, "paws");
  const git = (...args: string[]) => exec("git", ["-C", dir, ...args]);
  const events: string[] = [];
  const steps = new Map<string, CloseoutProgressStep>();
  const placed = new Map<string, number[]>();
  let base = "";
  const log = path.join(root, "commands.log");
  const failing = path.join(root, "failing.txt");
  const fail = async (ids: readonly string[]) => {
    options = { ...options, failing: [...ids] };
    await writeFile(failing, `${ids.join("\n")}\n`);
  };
  // Why: Written like the runner does it, one session for each set of commands that Closeout asks for.
  const remoteSession = async (carried: readonly string[]) => {
    await writeFile(log, "");
    const report = await createCloseoutSession(dir, {
      policy: () => checkoutPolicyFiles(dir, base),
      carried,
    }).runRemaining();
    events.push(...(await readFile(log, "utf8")).split("\n").filter(Boolean));
    expect(incompleteReport(report, carried)).toBeUndefined();
    return report;
  };
  const reports = new Map<string, Promise<string>>();
  const waited: string[] = [];
  const commandRunner: CloseoutCommandPort = {
    async runLogged(request) {
      if (options.remote) {
        const carried = request.deferred ?? [];
        const key = carried.join();
        if (options.waits && !waited.includes(key)) {
          waited.push(key);
          throw new CloseoutWaiting([key]);
        }
        const report = reports.get(key) ?? remoteSession(carried);
        reports.set(key, report);
        return loggedSessionCloseout(await report, request);
      }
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
    receipts: memoryReceipts(),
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
    async review(request) {
      events.push("review");
      options.reviews?.(request.itemId);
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
      [
        'specVersion: "0.1"',
        ...(options.top ? [options.top] : []),
        "items:",
        ...items.map((item) =>
          options.remote
            ? item.replace(
                /exec: \["(.*?)"\]/,
                (_, id) =>
                  `exec: ["sh", "-c", "echo ${id} >> ${log}; ! grep -qx ${id} ${failing}"]`,
              )
            : item,
        ),
        "",
      ].join("\n"),
    );
    if (options.config) await writeFile(path.join(dir, ".agents/paws.yaml"), options.config);
    await writeFile(path.join(dir, ".agents/skills/review/SKILL.md"), "# Review\n");
    await git("add", ".");
    await git("commit", "-m", "init");
    await git("push", "origin", "HEAD:main");
    base = (await git("rev-parse", "HEAD")).stdout.trim();
    await mkdir(path.join(dir, "src"));
    await writeFile(path.join(dir, "src/a.ts"), "export const unused = 1;\n");
    await git("add", ".");
    await git("commit", "-m", "task");
    const head = (await git("rev-parse", "HEAD")).stdout.trim();
    const gate = (bypasses: CloseoutBypass[] = []): ReturnType<typeof runCloseoutGate> =>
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
            placed.set(step.id, [...(placed.get(step.id) ?? []), step.ordinal]);
          },
          async output() {},
          async finish() {},
        },
        bypasses,
        ...(options.laterCi
          ? {
              fromCi: options.laterCi.map((id) => ({
                id,
                later: async () => {
                  events.push(`waited for ${id} in CI`);
                  return null;
                },
              })),
            }
          : {}),
      }).catch((error: unknown) => {
        if (error instanceof CloseoutWaiting) return gate(bypasses);
        throw error;
      });
    await fail(options.failing ?? []);
    let result = await gate();
    if (options.retry) {
      events.length = 0;
      reports.clear();
      await fail(options.retry);
      result = await gate();
    }
    if (options.bypass) {
      events.length = 0;
      reports.clear();
      const bypasses = [
        {
          questionId: "question",
          taskId: TASK,
          base,
          head,
          policyDigest: result.decision?.policy.digest ?? "",
          checkIds: options.bypass,
          actor: "linear-user",
          reason: "known flaky",
          at: 1,
        },
      ];
      result = await gate(bypasses);
      if (options.bypassRetry) {
        events.length = 0;
        reports.clear();
        await fail(options.bypassRetry);
        result = await gate(bypasses);
      }
    }
    const rows = Object.fromEntries(
      (result.decision?.items ?? []).map((item) => [item.id, [item.state, item.message]]),
    );
    return { result, events, steps, placed, rows, waited };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

describe("after", () => {
  test("on a remote runner, commands behind a plugin check or a review run once those passed", async () => {
    const items = [
      command("test"),
      plugin("flow", ", after: [test]"),
      command("smoke", ", after: [flow]"),
      command("report", ", after: [smoke]"),
      review("review"),
      command("publish", ", after: [review]"),
    ];
    const { result, events, rows } = await scenario(items, { remote: true });
    expect(events).toEqual(["test", "flow", "smoke", "report", "review", "publish"]);
    expect(rows.publish?.[0]).toBe("passed");
    expect(result.outcome).toBe("accepted");
    const held = await scenario(items, { remote: true, verdicts: { flow: "blocked" } });
    expect(held.events).toEqual(["test", "flow", "review", "publish"]);
    expect(held.rows.smoke).toEqual(["waiting", "waiting for flow"]);
    expect(held.result.outcome).not.toBe("accepted");
  }, 30_000);

  test("on a remote runner, Closeout stops for each set of commands and goes on with its answer", async () => {
    const { result, events, waited } = await scenario(
      [
        command("test"),
        plugin("flow", ", after: [test]"),
        command("smoke", ", after: [flow]"),
        review("review"),
        command("publish", ", after: [review]"),
      ],
      { remote: true, waits: true },
    );
    expect(waited.length).toBeGreaterThan(1);
    expect(new Set(events)).toEqual(new Set(["test", "flow", "smoke", "review", "publish"]));
    expect(result.outcome).toBe("accepted");
  }, 30_000);

  test.each([
    {
      name: "one behind a plugin check, one behind a review",
      behind: [command("smoke", ", after: [flow]"), command("publish", ", after: [review]")],
    },
    { name: "one behind both", behind: [command("publish", ", after: [flow, review]")] },
    {
      name: "one behind a command and a review",
      behind: [
        command("site", ", after: [flow, review]"),
        command("publish", ", after: [smoke, review]"),
        command("smoke", ", after: [flow]"),
      ],
    },
    {
      name: "one behind a plugin check that waits for a review",
      behind: [plugin("page", ", after: [review]"), command("publish", ", after: [page]")],
    },
  ])(
    "on a remote runner, no command runs twice when Closeout starts over: $name",
    async ({ behind }) => {
      const own = ["test", "lint", "smoke", "site", "publish"];
      for (const top of ["", "review_first: {}"])
        for (const extra of ["", ", parallel: true"]) {
          const { result, events } = await scenario(
            [
              ...[command("test"), command("lint", ", fast: true")],
              ...[plugin("flow", ", after: [test]"), review("review", extra), ...behind],
            ],
            { remote: true, waits: true, ...(top ? { top } : {}) },
          );
          const ran = events.filter((one) => own.includes(one)).toSorted();
          expect(ran).toEqual([...new Set(ran)]);
          expect(result.outcome).toBe("accepted");
        }
    },
    60_000,
  );

  test("on a remote runner, an approved bypass frees the checks behind the failed one", async () => {
    const { result, events, rows } = await scenario(
      [command("test"), command("smoke", ", after: [test]")],
      { remote: true, failing: ["test"], bypass: ["test"] },
    );
    expect(events).toContain("smoke");
    expect(rows.smoke?.[0]).toBe("passed");
    expect(result.outcome).toBe("accepted");
  }, 30_000);

  test("on a remote runner, a bypass frees a fast check, and one behind a check bypassed later", async () => {
    const fast = await scenario(
      [
        command("lint", ", fast: true"),
        command("types", ", fast: true, after: [lint]"),
        command("slow"),
        review("review"),
      ],
      { remote: true, failing: ["lint"], bypass: ["lint"], top: "review_first: {}" },
    );
    expect(fast.rows.types?.[0]).toBe("passed");
    expect(fast.result.outcome).toBe("accepted");
    const chain = await scenario(
      [plugin("flow"), command("smoke", ", after: [flow]"), command("report", ", after: [smoke]")],
      { remote: true, failing: ["smoke"], bypass: ["smoke"] },
    );
    expect(chain.rows.report?.[0]).toBe("passed");
    expect(chain.result.outcome).toBe("accepted");
  }, 30_000);

  test("a retry at the same commit runs a failed check behind a plugin check again", async () => {
    const { result, events } = await scenario(
      [command("test"), plugin("flow", ", after: [test]"), command("publish", ", after: [flow]")],
      { failing: ["publish"], retry: [] },
    );
    expect(events).toEqual(["test", "publish"]);
    expect(result.outcome).toBe("accepted");
  }, 30_000);

  test("on a remote runner, review_first keeps a check behind a plugin check for last", async () => {
    const { result, events } = await scenario(
      [
        command("smoke", ", after: [flow]"),
        command("lint", ", fast: true"),
        command("slow"),
        plugin("flow", ", after: [slow]"),
        review("review"),
      ],
      { remote: true, top: "review_first: {}" },
    );
    expect(events.slice(0, 2).sort()).toEqual(["lint", "review"]);
    expect(events.slice(2)).toEqual(["slow", "flow", "smoke"]);
    expect(result.outcome).toBe("accepted");
  }, 30_000);

  test("on a remote runner, a retry runs what waits behind a bypassed failure again", async () => {
    const { result, events, rows } = await scenario(
      [command("test"), command("smoke", ", after: [test]")],
      { remote: true, failing: ["test", "smoke"], bypass: ["test"], bypassRetry: ["test"] },
    );
    expect(events).toEqual(["test", "smoke"]);
    expect(rows.smoke?.[0]).toBe("passed");
    expect(result.outcome).toBe("accepted");
  }, 30_000);

  test("a failed review doesn't lose the answer of another one while a third still runs", async () => {
    const calls: string[] = [];
    const { result } = await scenario([review("good"), review("broken"), review("slow")], {
      retry: [],
      reviews(id) {
        calls.push(id);
        if (calls.length > 3) return;
        if (id === "broken") throw new Error("It crashed");
        if (id === "slow") throw new CloseoutWaiting(["slow"]);
      },
    });
    expect(calls).toEqual(["good", "broken", "slow", "broken", "slow"]);
    expect(result.outcome).toBe("accepted");
  }, 30_000);

  test("on a remote runner, a chain of fast checks runs past every bypassed one", async () => {
    const { result, rows } = await scenario(
      [
        command("lint", ", fast: true"),
        command("types", ", fast: true, after: [lint]"),
        command("format", ", fast: true, after: [types]"),
        command("slow"),
      ],
      {
        remote: true,
        failing: ["lint", "types"],
        bypass: ["lint", "types"],
        top: "review_first: {}",
      },
    );
    expect(rows.format?.[0]).toBe("passed");
    expect(result.outcome).toBe("accepted");
  }, 30_000);

  test("a failed fast check goes back to the agent, also with a review that waited for another one", async () => {
    const { result, rows } = await scenario(
      [
        command("lint", ", fast: true"),
        command("types", ", fast: true"),
        command("slow"),
        review("review", ", after: [lint]"),
      ],
      { failing: ["types"], top: "review_first: {}" },
    );
    expect(rows.review?.[0]).toBe("skipped");
    expect(result.outcome).toBe("exhausted");
  }, 30_000);

  test("a plugin check that passed already doesn't hold back the one behind it", async () => {
    const { result, events } = await scenario(
      [
        command("test"),
        plugin("check"),
        command("build", ", after: [check]"),
        plugin("flow", ", after: [test]"),
        plugin("publish", ", after: [flow, build]"),
      ],
      { failing: ["build"], retry: ["test"] },
    );
    expect(events).toEqual(["test", "build", "publish"]);
    expect(result.decision?.decision).toBe("rejected");
  }, 30_000);

  test("a check that runs later keeps its place behind the rules", async () => {
    const { placed } = await scenario(
      [command("test"), plugin("flow", ", after: [test]"), command("smoke", ", after: [flow]")],
      {},
    );
    expect(placed.get("smoke")?.at(-1)).toBe(-1);
    expect(placed.get("test")).not.toContain(-1);
  }, 30_000);

  test("a check that CI still runs is not awaited once another check failed", async () => {
    const { events, rows } = await scenario(
      [command("lint"), plugin("flow"), command("deploy", ", after: [flow]")],
      { failing: ["lint"], laterCi: ["deploy"] },
    );
    expect(events).toEqual(["lint", "flow"]);
    expect(rows.deploy?.[0]).toBe("missing");
  }, 30_000);

  test("setup runs once, though the checks behind a plugin check get their own run", async () => {
    const { result, events } = await scenario(
      [
        command("test"),
        plugin("flow", ", after: [test]"),
        plugin("check", ", after: [flow]"),
        review("review"),
        plugin("last", ", after: [review]"),
      ],
      { config: "version: 1\nsetup: [{ id: install, run: install, timeout: 30s }]\n" },
    );
    expect(events).toEqual(["install", "test", "flow", "check", "review", "last"]);
    expect(result.outcome).toBe("accepted");
  }, 30_000);

  test("evidence waits for the check it names, and a waiting step doesn't count as failed", async () => {
    const { rows, steps } = await scenario(
      [
        command("test"),
        plugin("flow", ", after: [test]"),
        "  - { id: video, kind: evidence, gate: beforePR, media: [video], producer: demo, after: [test] }",
      ],
      { failing: ["test"] },
    );
    expect(rows.video).toEqual(["waiting", "waiting for test"]);
    expect(steps.get("flow")?.state).not.toBe("blocked");
  }, 30_000);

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

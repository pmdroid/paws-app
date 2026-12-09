import { afterEach, describe, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  createCloseoutSession,
  PROBE_TIMEOUT_SECONDS,
  probeArgv,
  trustedPolicyFiles,
  trustedProbePassIds,
  workspacePolicyFiles,
  type CloseoutCommandPort,
  type CloseoutSessionEvent,
  type TurnPass,
  type CloseoutProgress,
  type ResolvedRule,
} from "../closeout-spec";
import type { CodexReviewer } from "./reviewer";
import { evaluateCandidate, runCloseoutGate } from "./run";
import { loggedSessionProbe, sessionProbeResult } from "./session-report";

const exec = promisify(execFile);
const TASK = "PAS-789";
const PROBE = ".agents/probes/rule.ts";

const POLICY = [
  "version: 1",
  "probes:",
  "  - id: probe-rule",
  "    summary: The probe's rule holds.",
  `    probe: ${PROBE}`,
  "    failOn: P1",
  "",
].join("\n");

/** Prints what it was given and how it ran, then runs `body`. */
function probe(body: string): string {
  return [
    "const args = process.argv.slice(2);",
    "const arg = (name: string) => args[args.indexOf(name) + 1] ?? '';",
    "console.log(JSON.stringify({ self: process.argv[1], cwd: process.cwd(), home: process.env.HOME, tmp: process.env.TMPDIR, paws: process.env.PAWS_HOME ?? null, base: arg('--base'), head: arg('--head'), repo: arg('--repo') }));",
    body,
    "",
  ].join("\n");
}

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

/** `probe-rule` waits for a person when it fails; `fix-rule` runs the same probe and goes to the agent. */
const APPROVE_POLICY = [
  "version: 1",
  "probes:",
  "  - id: probe-rule",
  "    summary: No removed field or route.",
  `    probe: ${PROBE}`,
  "    failOn: P1",
  "    onFail: approve",
  "",
].join("\n");

const MIXED_POLICY = [
  APPROVE_POLICY.trimEnd(),
  "  - id: fix-rule",
  "    summary: The fix rule holds.",
  `    probe: ${PROBE}`,
  "    failOn: P1",
  "",
].join("\n");

describe("progress writes", () => {
  test("each write lands before the next one starts, in call order", async () => {
    const repo = await candidateRepo(probe("console.log('one');"));
    const calls: string[] = [];
    const slow = async (name: string) => {
      calls.push(`start ${name}`);
      await new Promise((resume) => setTimeout(resume, 5));
      calls.push(`end ${name}`);
    };
    const result = await evaluateRepo(repo, {
      begin: () => slow("begin"),
      step: (_identity, step) => slow(`step ${step.id} ${step.state}`),
      output: (_identity, stepId) => slow(`output ${stepId}`),
      finish: (_identity, decision) => slow(`finish ${decision}`),
    });

    expect(result.outcome).toBe("accepted");
    for (let index = 0; index < calls.length; index += 2) {
      expect(calls[index]!.replace("start ", "")).toBe(calls[index + 1]!.replace("end ", ""));
    }
    const ended = calls.filter((call) => call.startsWith("end ")).map((call) => call.slice(4));
    expect(ended[0]).toBe("begin");
    expect(ended.at(-1)).toBe("finish accepted");
    const running = ended.indexOf("step probe-rule running");
    const output = ended.indexOf("output probe-rule");
    const passed = ended.indexOf("step probe-rule passed");
    expect(running).toBeGreaterThan(0);
    expect(output).toBeGreaterThan(running);
    expect(passed).toBeGreaterThan(output);
  });

  test("a failing write blocks the evaluation with its error instead of being dropped", async () => {
    const repo = await candidateRepo(probe("process.exit(0);"));
    const written: string[] = [];
    const result = await evaluateRepo(repo, {
      async begin() {},
      async step(_identity, step) {
        if (step.state === "passed") throw new Error("acme database unavailable");
        written.push(step.state);
      },
      async output() {},
      async finish(_identity, decision) {
        written.push(`finish ${decision}`);
      },
    });

    expect(result.outcome).toBe("blocked");
    expect(result.error).toContain("acme database unavailable");
    expect(written).not.toContain("passed");
    expect(written.at(-1)).toBe("finish blocked");
  });
});

describe("rules set to approve", () => {
  const failing = probe("console.error('removed field Task.title'); process.exit(1);");

  test("a failing approve rule stays out of the handoff and waits with its finding", async () => {
    const repo = await candidateRepo(failing, {}, APPROVE_POLICY);
    const result = await runCloseoutGate(gateInput(repo));

    expect(result.handoff ?? "").not.toContain("probe-rule");
    expect(result).toMatchObject({ outcome: "exhausted", fixAttempts: 0, head: repo.head });
    expect(result.ruleApprovals).toEqual([
      {
        id: "probe-rule",
        summary: "No removed field or route.",
        message: expect.stringContaining("probe exited 1"),
        attempt: 1,
        feedback: expect.stringContaining("removed field Task.title"),
      },
    ]);
  });

  test("only the fix rule goes to the agent when both break", async () => {
    const repo = await candidateRepo(failing, {}, MIXED_POLICY);
    const held = await runCloseoutGate(gateInput(repo));
    expect(held.handoff).toContain("fix-rule (rule): failed");
    expect(held.handoff).not.toContain("probe-rule");
    expect(held.ruleApprovals?.map((rule) => rule.id)).toEqual(["probe-rule"]);
  });

  test("an approval passes the rule for its head only", async () => {
    const repo = await candidateRepo(failing, {}, APPROVE_POLICY);
    const policyDigest = (await evaluateRepo(repo)).decision!.policy.digest!;
    const approval = {
      questionId: "question-1",
      taskId: TASK,
      base: repo.base,
      head: repo.head,
      policyDigest,
      checkIds: ["probe-rule"],
      actor: "lead",
      actorName: "Lea Lead",
      reason: "The contract change is intended.",
    };

    const approved = await runCloseoutGate({ ...gateInput(repo), bypasses: [approval] });
    expect(approved.outcome).toBe("accepted");
    expect(approved.ruleApprovals).toBeUndefined();
    expect(approved.summary).toContain("probe-rule: The contract change is intended.");

    const other = await runCloseoutGate({
      ...gateInput(repo),
      bypasses: [{ ...approval, head: repo.base }],
    });
    expect(other.outcome).toBe("exhausted");
    expect(other.decision?.items[0]?.state).toBe("failed");
    expect(other.ruleApprovals?.map((rule) => rule.id)).toEqual(["probe-rule"]);
  });
});

describe("rule probes", () => {
  test("a probe that exits 0 against a clean candidate at the expected head passes", async () => {
    const repo = await candidateRepo(probe("process.exit(0);"));
    const output = captured();
    const result = await evaluateRepo(repo, output.progress);

    expect(result.outcome).toBe("accepted");
    expect(result.decision?.items).toContainEqual(
      expect.objectContaining({ id: "probe-rule", kind: "rule", state: "passed" }),
    );
    const seen = JSON.parse(output.stdout().trim().split("\n")[0]!) as Record<string, string>;
    expect(seen.base).toBe(repo.base);
    expect(seen.head).toBe(repo.head);
    expect(seen.repo).not.toBe(repo.dir);
    for (const where of [seen.self, seen.cwd, seen.home, seen.tmp]) {
      expect(where!.startsWith(seen.repo!)).toBe(false);
      expect(where!.startsWith(repo.dir)).toBe(false);
      expect(where!.startsWith(repo.pawsHome)).toBe(false);
    }
    expect(seen.home).not.toBe(process.env.HOME);
    expect(seen.paws).toBeNull();
  });

  test.each(["same head", "new head", "new script", "different hash", "dirty", "long id"] as const)(
    "Closeout decides whether to rerun an in-turn probe for %s",
    async (change) => {
      const source = probe(
        "if (await Bun.file(arg('--repo') + '/src/a.ts').text() !== 'b\\n') process.exit(1);",
      );
      const ruleId = change === "long id" ? "x".repeat(195) : "probe-rule";
      const id = `probe:${ruleId}`;
      const repo = await candidateRepo(
        source,
        { [PROBE]: "process.exit(1);\n" },
        POLICY.replace("probe-rule", ruleId),
      );
      if (change === "dirty") await writeFile(path.join(repo.dir, "src/a.ts"), "dirty\n");
      const events: CloseoutSessionEvent[] = [];
      const session = createCloseoutSession(repo.dir, {
        policy: () => trustedPolicyFiles(repo.dir),
        probeChecks: true,
        onProgress: (event) => events.push(event),
      });

      expect(await session.run(id)).toBe(`${id} passed.`);
      const finished = events.find((event) => event.type === "finished")!;
      expect(finished).toMatchObject({
        id,
        state: "passed",
        command: sha256(source),
        base: repo.base,
        head: repo.head,
        clean: change !== "dirty",
      });
      const seen = JSON.parse(finished.stdout);
      expect(seen.head).toBe(repo.head);
      expect(seen.repo).not.toBe(repo.dir);
      const pass: TurnPass = {
        ...finished,
        at: Date.now(),
        base: finished.base!,
        policyDigest: finished.policyDigest!,
        ...(finished.clean ? {} : { rejected: "dirty" }),
      };
      if (change === "new head") {
        await exec("git", ["-C", repo.dir, "commit", "--allow-empty", "-qm", "next"]);
        repo.head = (await exec("git", ["-C", repo.dir, "rev-parse", "HEAD"])).stdout.trim();
        expect(JSON.parse((await session.recorded())!).pending).toContain(pass.id);
      }
      if (change === "new script") {
        await exec("git", ["-C", repo.dir, "switch", "--detach", repo.base]);
        await writeFile(path.join(repo.dir, PROBE), probe("console.log('new probe');"));
        await exec("git", ["-C", repo.dir, "commit", "-qam", "replace probe"]);
        await exec("git", ["-C", repo.dir, "push", "-q", "origin", "HEAD:main"]);
        await exec("git", ["-C", repo.dir, "switch", "--detach", repo.head]);
        expect(JSON.parse(await session.report()).pending).toContain(pass.id);
      }
      if (change === "different hash") pass.command = sha256("other bytes");

      const carried = await trustedProbePassIds(repo.dir, [pass], repo.base, repo.head);
      expect(carried).toEqual(change === "same head" ? [pass.id] : []);
      if (carried.length > 0) {
        const checks = createCloseoutSession(repo.dir, {
          policy: () => trustedPolicyFiles(repo.dir),
          rulesFirst: true,
          carried,
        });
        expect(JSON.parse(await checks.runRemaining()).rules).toEqual([
          {
            id: ruleId,
            summary: "The probe's rule holds.",
            matched_paths: [PROBE, "src/a.ts"],
          },
        ]);
      }
      const output = captured();
      const result = await evaluateRepo(repo, output.progress, undefined, [pass]);
      expect(result.outcome).toBe("accepted");
      const message = result.decision?.items.find((item) => item.id === ruleId)?.message;
      if (change === "same head" || change === "long id") {
        expect(message).toContain("passed in the agent's turn");
        expect(output.stdout()).toBe("");
      } else {
        expect(message).toBe("exited 0");
        expect(output.stdout()).toContain(`"head":"${repo.head}"`);
      }
    },
  );

  test("a probe that exits 1 fails its rule and the finding carries the output", async () => {
    const repo = await candidateRepo(
      probe("console.error('removed field Task.title'); process.exit(1);"),
    );
    const result = await runCloseoutGate(gateInput(repo));

    expect(result.outcome).not.toBe("accepted");
    expect(result.handoff).toContain("probe-rule (rule): failed — probe exited 1; P1 finding");
    expect(result.handoff).toContain("removed field Task.title");
  });

  test("a remote command runner without runProbe still gets the rule judged here", async () => {
    // The rule has no `paths`, so it applies to every candidate.
    const rule = probe(
      [
        "const read = Bun.spawnSync(['git', '-C', arg('--repo'), 'show', `${arg('--head')}:src/a.ts`]);",
        "if (read.stdout.toString().includes('forbidden')) { console.log('src/a.ts:1 says forbidden'); process.exit(1); }",
        "process.exit(0);",
      ].join("\n"),
    );
    const clean = await candidateRepo(rule);
    const accepted = await evaluateRepo(clean, undefined, remoteCommands());
    expect(accepted.outcome).toBe("accepted");
    expect(accepted.decision?.items).toContainEqual(
      expect.objectContaining({ id: "probe-rule", kind: "rule", state: "passed" }),
    );

    const broken = await candidateRepo(rule, { "src/a.ts": "forbidden\n" });
    const rejected = await evaluateRepo(broken, undefined, remoteCommands());
    expect(rejected.outcome).toBe("rejected");
    expect(rejected.decision?.items).toContainEqual(
      expect.objectContaining({
        id: "probe-rule",
        kind: "rule",
        state: "failed",
        message: "probe exited 1; P1 finding: The probe's rule holds.",
      }),
    );
    for (const result of [accepted, rejected])
      expect(result.decision?.items.some((item) => item.state === "missing")).toBe(false);
  });

  test("a probe that crashes is reported with its error", async () => {
    const repo = await candidateRepo(
      probe("throw new Error('could not parse src/a.ts at the candidate head');"),
    );
    const result = await runCloseoutGate({ ...gateInput(repo), commandRunner: remoteCommands() });

    expect(result.outcome).not.toBe("accepted");
    expect(result.handoff).toContain("probe-rule (rule): failed — probe exited 1");
    expect(result.handoff).toContain("could not parse src/a.ts at the candidate head");
  });

  test("a probe runner that fails blocks with its reason instead of leaving the rule missing", async () => {
    const repo = await candidateRepo(probe("process.exit(0);"));
    const result = await evaluateRepo(repo, undefined, {
      ...remoteCommands(),
      async runProbe() {
        throw new Error("the runner went away");
      },
    });

    expect(result.outcome).toBe("blocked");
    expect(result.decision?.message).toBe(
      `rule probe-rule: probe ${PROBE} could not run: the runner went away`,
    );
  });

  test("replacing the worktree copy of the probe still runs the policy bytes", async () => {
    const repo = await candidateRepo(probe("console.log('policy bytes'); process.exit(1);"), {
      [PROBE]: "console.log('candidate bytes'); process.exit(0);\n",
    });
    const output = captured();
    const result = await evaluateRepo(repo, output.progress);

    expect(result.outcome).toBe("rejected");
    expect(output.stdout()).toContain("policy bytes");
    expect(output.stdout()).not.toContain("candidate bytes");
  });

  test("a probe that dirties the tree fails the rule", async () => {
    const repo = await candidateRepo(
      probe("await Bun.write(arg('--repo') + '/stray.txt', 'x'); process.exit(0);"),
    );
    const result = await evaluateRepo(repo);

    expect(result.decision?.items).toContainEqual(
      expect.objectContaining({
        id: "probe-rule",
        state: "failed",
        message: expect.stringContaining("probe left the worktree dirty"),
      }),
    );
  });

  test("uncommitted changes already in the checkout fail the rule", async () => {
    const repo = await candidateRepo(probe("process.exit(0);"));
    await writeFile(path.join(repo.dir, "src/a.ts"), "uncommitted\n");
    const session = createCloseoutSession(repo.dir, {
      policy: async () => trustedPolicyFiles(repo.dir),
    });
    const report = JSON.parse(await session.report({ probes: true })) as {
      rules: { id: string; result?: { exitCode: number; dirty: boolean } }[];
    };

    expect(report.rules[0]?.result).toMatchObject({ exitCode: 0, dirty: true });
    const rule = policyRule(sha256(probe("process.exit(0);")));
    const stored = loggedSessionProbe(JSON.stringify(report), {
      rule,
      bytes: undefined,
      base: repo.base,
      head: repo.head,
      checkout: repo.dir,
      argv: probeArgv(rule, repo.base, repo.head),
      timeoutSeconds: PROBE_TIMEOUT_SECONDS,
      logFile: path.join(repo.root, "probe.log"),
      artifactPath: "logs/probe.log",
    });
    expect(stored).toMatchObject({ exitCode: 0, dirty: true });
  });

  test("a probe that moves HEAD fails the rule", async () => {
    const repo = await candidateRepo(
      probe(
        "Bun.spawnSync(['git', '-C', arg('--repo'), 'checkout', '-q', '--detach', 'HEAD~1']); process.exit(0);",
      ),
    );
    const result = await evaluateRepo(repo);

    expect(result.decision?.items).toContainEqual(
      expect.objectContaining({
        id: "probe-rule",
        state: "failed",
        message: expect.stringContaining("probe moved HEAD"),
      }),
    );
  });

  test("an implementer run_closeout of a rule id records no pass", async () => {
    const repo = await candidateRepo(probe("process.exit(0);"));
    const session = createCloseoutSession(repo.dir, {
      policy: async () => workspacePolicyFiles(repo.dir),
    });

    const ran = await session.run("probe-rule");
    expect(ran).toContain("is not a check this session runs");
    const report = JSON.parse(await session.report()) as {
      rules: { id: string; summary: string; matched_paths: string[]; result?: unknown }[];
    };
    expect(report.rules).toEqual([
      { id: "probe-rule", summary: "The probe's rule holds.", matched_paths: ["src/a.ts"] },
    ]);
  });

  test("a runner's stored result counts only when hash, argv, head and timeout match", async () => {
    const policyProbe = probe("console.log('policy bytes'); process.exit(1);");
    const repo = await candidateRepo(policyProbe, {
      [PROBE]: "console.log('candidate bytes'); process.exit(0);\n",
    });
    const session = createCloseoutSession(repo.dir, {
      policy: async () => trustedPolicyFiles(repo.dir),
    });
    const report = await session.report({ probes: true });
    const rule = policyRule(sha256(policyProbe));
    const request = {
      rule,
      bytes: undefined,
      base: repo.base,
      head: repo.head,
      checkout: repo.dir,
      argv: probeArgv(rule, repo.base, repo.head),
      timeoutSeconds: PROBE_TIMEOUT_SECONDS,
      logFile: path.join(repo.root, "probe.log"),
      artifactPath: "logs/probe.log",
    };

    const result = loggedSessionProbe(report, request);
    expect(result).toMatchObject({ exitCode: 1, probeSha256: rule.probeSha256, dirty: false });
    expect(sessionProbeResult(report, request)?.stdout).toContain("policy bytes");
    for (const changed of [
      { rule: policyRule(sha256("other bytes")) },
      { head: repo.base },
      { argv: [...request.argv.slice(0, -1), repo.dir] },
      { timeoutSeconds: PROBE_TIMEOUT_SECONDS + 1 },
    ])
      expect(sessionProbeResult(report, { ...request, ...changed })).toBeUndefined();
  });
});

function policyRule(probeSha256: string): ResolvedRule {
  return {
    id: "probe-rule",
    probe: PROBE,
    probeSha256,
    exec: ["bun"],
    summary: "The probe's rule holds.",
    failOn: "P1",
    onFail: "fix",
  };
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function gateInput(repo: Repo) {
  return {
    worktree: repo.dir,
    taskId: TASK,
    base: repo.base,
    head: repo.head,
    candidate: candidate(),
    pawsHome: repo.pawsHome,
    reviewer: noReviewer(),
  };
}

function candidate() {
  return { session: "impl-session", model: "claude", provider: "anthropic" };
}

function noReviewer(): CodexReviewer {
  return {
    async review() {
      throw new Error("reviewer should not be called");
    },
  };
}

function captured(): { progress: CloseoutProgress; stdout: () => string } {
  let stdout = "";
  return {
    progress: {
      async begin() {},
      async step() {},
      async output(_identity, stepId, stream, text) {
        if (stepId === "probe-rule" && stream === "stdout") stdout += text;
      },
      async finish() {},
    },
    stdout: () => stdout,
  };
}

type Repo = {
  root: string;
  dir: string;
  base: string;
  head: string;
  pawsHome: string;
};

/** Like the orchestrator's remote runner: it relays command results and runs no probe. */
function remoteCommands(): CloseoutCommandPort {
  return {
    async runLogged(request) {
      throw new Error(`no command ${request.itemId} in this policy`);
    },
  };
}

function evaluateRepo(
  repo: Repo,
  progress?: CloseoutProgress,
  commandRunner?: CloseoutCommandPort,
  fromTurn?: readonly TurnPass[],
) {
  return evaluateCandidate({
    ...(fromTurn ? { fromTurn } : {}),
    ...(commandRunner ? { commandRunner } : {}),
    worktree: repo.dir,
    taskId: TASK,
    base: repo.base,
    head: repo.head,
    candidate: candidate(),
    pawsHome: repo.pawsHome,
    reviewer: noReviewer(),
    ...(progress ? { progress } : {}),
  });
}

/**
 * `origin/main` holds the policy and `probeSource`. The candidate commit on top changes
 * `src/a.ts` and writes `candidateFiles`.
 */
async function candidateRepo(
  probeSource: string,
  candidateFiles: Record<string, string> = {},
  policy: string = POLICY,
): Promise<Repo> {
  const root = await mkdtemp(path.join(tmpdir(), "paws-rule-probe-"));
  roots.push(root);
  const bare = path.join(root, "origin.git");
  const dir = path.join(root, "repo");
  const pawsHome = path.join(root, "paws");
  await mkdir(pawsHome);
  await exec("git", ["init", "--bare", "-b", "main", bare]);
  await exec("git", ["clone", bare, dir]);
  await exec("git", ["-C", dir, "config", "user.email", "paws-test@example.com"]);
  await exec("git", ["-C", dir, "config", "user.name", "Paws Test"]);
  await exec("git", ["-C", dir, "config", "commit.gpgsign", "false"]);
  const write = async (files: Record<string, string>) => {
    for (const [name, body] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(dir, name)), { recursive: true });
      await writeFile(path.join(dir, name), body);
    }
    await exec("git", ["-C", dir, "add", "."]);
  };
  await write({
    ".agents/closeout.yaml": 'specVersion: "0.1"',
    ".agents/paws.yaml": policy,
    [PROBE]: probeSource,
    "src/a.ts": "a\n",
  });
  await exec("git", ["-C", dir, "commit", "-qm", "main"]);
  await exec("git", ["-C", dir, "push", "-q", "origin", "HEAD:main"]);
  await exec("git", ["-C", dir, "fetch", "-q", "origin"]);
  const base = (await exec("git", ["-C", dir, "rev-parse", "HEAD"])).stdout.trim();
  await write({ "src/a.ts": "b\n", ...candidateFiles });
  await exec("git", ["-C", dir, "commit", "-qm", "candidate"]);
  const head = (await exec("git", ["-C", dir, "rev-parse", "HEAD"])).stdout.trim();
  return { root, dir, base, head, pawsHome };
}

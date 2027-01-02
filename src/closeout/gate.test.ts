import { describe, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { ZodError } from "zod";
import { addReview } from "../../test/add-review";
import { memoryReceipts } from "../../test/verify-receipts";
import { RunnerCommandRejectedError } from "../core";
import { buildCheckRecord } from "./check-record";
import { createCloseoutGate } from "./gate";
import {
  evaluateCandidate,
  runCloseoutGate,
  decideCloseoutGate,
  snapshotRetryBaseline,
} from "./run";
import type { Reviewer, ReviewRequest } from "./reviewer";
import {
  reviewRecordsSince,
  reviewRequirements,
  type CloseoutProgressStep,
  type CloseoutProgress,
} from "../closeout-spec";

const exec = promisify(execFile);
const TASK = "ENG-123";

const SKILL = `---
name: adversarial-review
description: Review the candidate. Report findings. Do not decide acceptance.
---

# Review

Report findings. An empty list means the change is fine.
`;

describe("closeout gate", () => {
  test("changed checkout exclusions invalidate evidence for the same candidate", async () => {
    const repo = await originRepo({
      ".agents/closeout.yaml": policy([
        {
          id: "layout",
          kind: "command",
          exec: ["sh", "-c", "test ! -e large/file"],
          timeoutSeconds: 30,
        },
      ]),
      "large/file": "kept in Git",
    });
    try {
      const input = {
        worktree: repo.dir,
        taskId: TASK,
        base: repo.base,
        head: repo.head,
        candidate: candidate(),
        pawsHome: repo.pawsHome,
        reviewer: throwingReviewer(),
      };
      const sparse = await evaluateCandidate({ ...input, checkoutExclusions: ["large"] });
      expect(sparse.outcome).toBe("accepted");
      const full = await evaluateCandidate(input);
      expect(full.outcome).toBe("rejected");
      expect(full.decision?.policy.digest).not.toBe(sparse.decision?.policy.digest);
    } finally {
      await repo.cleanup();
    }
  });

  test("preflight reads review independence from trusted origin policy", async () => {
    const repo = await originRepo({
      ".agents/closeout.yaml": policy([reviewItem("adversarial-review")]),
      ".agents/skills/adversarial-review/SKILL.md": SKILL,
    });
    try {
      await writeFile(path.join(repo.dir, ".agents/closeout.yaml"), policy([]));
      expect(await reviewRequirements(repo.dir)).toEqual({
        ok: true,
        items: [
          {
            id: "adversarial-review",
            gate: "beforePR",
            independence: { differentSession: true, differentModel: true },
            issueMatch: "inform",
            parallel: false,
            failOn: "P1",
          },
        ],
      });
    } finally {
      await repo.cleanup();
    }
  });

  test("preflight fails closed when the trusted policy cannot load", async () => {
    const repo = await originRepo({ ".agents/closeout.yaml": "specVersion: invalid\n" });
    try {
      expect((await reviewRequirements(repo.dir)).ok).toBe(false);
    } finally {
      await repo.cleanup();
    }
  });

  test("the summary names the task by its Linear identifier and keeps the path id for evidence", async () => {
    const repo = await originRepo({ ".agents/closeout.yaml": policy([alwaysPass("test")]) });
    try {
      const pathId = "PAS-367-01M5NDWPQZ0JQ91E1MFMVEY6EP";
      const gate = createCloseoutGate({
        candidate: candidate(),
        pawsHome: repo.pawsHome,
        reviewer: throwingReviewer(),
      });
      const verdict = await gate.run({
        taskId: pathId,
        taskLabel: "PAS-367",
        worktree: repo.dir,
        baseSha: repo.head,
        headSha: repo.head,
      });
      expect(verdict.decision).toBe("accepted");
      expect(verdict.summary.split("\n")).toContain("Task: PAS-367");
      expect(verdict.summary).not.toContain(pathId);
      expect(verdict.result?.taskId).toBe(pathId);
      const baseline = await snapshotRetryBaseline(pathId, repo.pawsHome);
      expect(baseline.some((key) => key.includes(pathId))).toBe(true);
      expect(await snapshotRetryBaseline("PAS-367", repo.pawsHome)).toEqual([]);
    } finally {
      await repo.cleanup();
    }
  });

  test("a rejection ends exhausted with the handoff after one evaluation", async () => {
    const repo = await originRepo({
      ".agents/closeout.yaml": policy([commandUntilOk("test")]),
    });
    const recorded: string[] = [];
    try {
      const result = await runCloseoutGate({
        worktree: repo.dir,
        taskId: TASK,
        base: repo.base,
        head: repo.head,
        candidate: candidate(),
        pawsHome: repo.pawsHome,
        reviewer: throwingReviewer(),
        reportDir: path.join(repo.root, "report"),
        recorder: {
          async record(verdict) {
            recorded.push(verdict.outcome);
          },
        },
      });
      expect(result).toMatchObject({ outcome: "exhausted", fixAttempts: 0, evaluations: 1 });
      expect(result.decision?.decision).toBe("rejected");
      expect(result.handoff).toContain("test");
      expect(recorded).toEqual(["exhausted"]);
      const report = await readFile(
        path.join(repo.root, "report", "closeout-verdict.json"),
        "utf8",
      );
      expect(report).toContain('"outcome": "exhausted"');
    } finally {
      await repo.cleanup();
    }
  });

  test.each([
    { sameModel: true, sameSession: false, failure: "differentModel" },
    { sameModel: false, sameSession: true, failure: "differentSession" },
    { sameModel: false, sameSession: false, failure: undefined },
  ] as const)(
    "checks independence and persists an independent review ($sameModel, $sameSession)",
    async ({ sameModel, sameSession, failure }) => {
      const repo = await originRepo({
        ".agents/closeout.yaml": policy([reviewItem("review")]),
        ".agents/skills/adversarial-review/SKILL.md": SKILL,
      });
      try {
        const producer = {
          ...candidate(),
          session: sameSession ? candidate().session : "review-session",
          ...(sameModel ? {} : { model: "gpt-other", provider: "openai" }),
        };
        const input = {
          worktree: repo.dir,
          taskId: TASK,
          base: repo.base,
          head: repo.head,
          candidate: candidate(),
          pawsHome: repo.pawsHome,
          reviewer: {
            async review() {
              return { ...producer, findings: [] };
            },
          },
        };
        const evaluation = await evaluateCandidate(input);
        const item = evaluation.decision?.items[0];
        if (failure) {
          expect(item?.message).toBe(`reviewer does not satisfy ${failure}`);
        } else {
          expect(evaluation.outcome).toBe("accepted");
          await exec("git", ["-C", repo.dir, "commit", "--allow-empty", "-m", "New head"]);
          const head = (await exec("git", ["-C", repo.dir, "rev-parse", "HEAD"])).stdout.trim();
          const carried = await evaluateCandidate({
            ...input,
            head,
            carried: [{ id: "review", head: repo.head }],
            reviewer: throwingReviewer(),
          });
          expect(carried.outcome).toBe("accepted");
          const records = await reviewRecordsSince(
            path.join(repo.pawsHome, "closeout/evidence", TASK),
            [],
          );
          expect(records.find((record) => record.head === head)).toMatchObject({
            carried: { head: repo.head },
            producer,
          });
        }
        const records = await reviewRecordsSince(
          path.join(repo.pawsHome, "closeout/evidence", TASK),
          [],
        );
        expect(records.find((record) => record.head === repo.head)?.producer).toEqual(producer);
      } finally {
        await repo.cleanup();
      }
    },
  );

  test("the review step records how long the reviewer took and the tokens it reported", async () => {
    const repo = await originRepo({
      ".agents/closeout.yaml": policy([reviewItem("adversarial-review")]),
      ".agents/skills/adversarial-review/SKILL.md": SKILL,
    });
    const steps: CloseoutProgressStep[] = [];
    try {
      const evaluation = await evaluateCandidate({
        worktree: repo.dir,
        taskId: TASK,
        base: repo.base,
        head: repo.head,
        candidate: candidate(),
        pawsHome: repo.pawsHome,
        progress: {
          async begin() {},
          async step(_identity, step) {
            if (step.kind === "review") steps.push(step);
          },
          async output() {},
          async finish() {},
        },
        reviewer: {
          async review() {
            await Bun.sleep(40);
            return {
              session: "codex-session",
              model: "codex",
              provider: "openai",
              findings: [],
              tokens: 48_000,
            };
          },
        },
      });
      expect(evaluation.outcome).toBe("accepted");
      const passed = steps.at(-1)!;
      expect(passed.state).toBe("passed");
      expect(passed.tokens).toBe(48_000);
      expect(passed.durationMs).toBeGreaterThanOrEqual(35);
      expect(steps[0]!.durationMs ?? null).toBeNull();
    } finally {
      await repo.cleanup();
    }
  });

  test("a reused acme rejection retains findings in progress and the handoff", async () => {
    const repo = await originRepo({
      ".agents/closeout.yaml": policy([reviewItem("independent-review")]),
      ".agents/skills/adversarial-review/SKILL.md": SKILL,
    });
    const steps: CloseoutProgressStep[] = [];
    try {
      const input = {
        worktree: repo.dir,
        taskId: TASK,
        base: repo.base,
        head: repo.head,
        candidate: candidate(),
        pawsHome: repo.pawsHome,
        reviewer: {
          async review() {
            return {
              session: "acme-review",
              model: "codex",
              provider: "openai",
              findings: [
                {
                  severity: "P1" as const,
                  location: "src/acme.ts",
                  explanation: "Acme loses the rejected findings",
                  evidence: "acme reproduction",
                },
              ],
            };
          },
        },
      };
      await evaluateCandidate(input);
      const result = await decideCloseoutGate({
        ...input,
        reviewer: throwingReviewer(),
        progress: {
          async begin() {},
          async output() {},
          async finish() {},
          async step(_identity, step) {
            steps.push(step);
          },
        },
      });
      expect(result.handoff).toContain("P1 at src/acme.ts: Acme loses the rejected findings");
      expect(steps.at(-1)?.findings).toContain("Acme loses the rejected findings");
    } finally {
      await repo.cleanup();
    }
  });

  test("an unreadable acme review record is set aside so the retry reviews again", async () => {
    const repo = await originRepo({
      ".agents/closeout.yaml": policy([reviewItem("independent-review")]),
      ".agents/skills/adversarial-review/SKILL.md": SKILL,
    });
    let reviews = 0;
    try {
      const input = {
        worktree: repo.dir,
        taskId: TASK,
        base: repo.base,
        head: repo.head,
        candidate: candidate(),
        pawsHome: repo.pawsHome,
        reviewer: {
          async review() {
            reviews += 1;
            return { session: "acme-review", model: "codex", provider: "openai", findings: [] };
          },
        },
      };
      await evaluateCandidate(input);
      expect(reviews).toBe(1);
      const records = [
        ...new Bun.Glob("**/independent-review/*.json").scanSync({
          cwd: repo.pawsHome,
          absolute: true,
          dot: true,
        }),
      ];
      expect(records).toHaveLength(1);
      await writeFile(records[0]!, '{ "acme": ');

      const unreadable = await evaluateCandidate(input);
      expect(unreadable.reviewerFault).toContain("review output unreadable");
      expect(reviews).toBe(1);

      const retried = await evaluateCandidate(input);
      expect(reviews).toBe(2);
      expect(retried.reviewerFault).toBeUndefined();
      expect(retried.outcome).toBe("accepted");
    } finally {
      await repo.cleanup();
    }
  });

  test("the review step records failOn and which findings are in pre-existing code", async () => {
    const repo = await originRepo({
      ".agents/closeout.yaml": policy([reviewItem("adversarial-review")]),
      ".agents/skills/adversarial-review/SKILL.md": SKILL,
    });
    const steps: CloseoutProgressStep[] = [];
    try {
      await evaluateCandidate({
        worktree: repo.dir,
        taskId: TASK,
        base: repo.base,
        head: repo.head,
        candidate: candidate(),
        pawsHome: repo.pawsHome,
        progress: {
          async begin() {},
          async step(_identity, step) {
            if (step.kind === "review") steps.push(step);
          },
          async output() {},
          async finish() {},
        },
        reviewer: {
          async review() {
            return {
              session: "codex-session",
              model: "codex",
              provider: "openai",
              findings: [
                { severity: "P1", location: "src/a.ts:3", explanation: "old", evidence: "seen" },
                { severity: "P1", location: "src/b", explanation: "new", evidence: "seen" },
              ],
            };
          },
        },
      });
      const judged = steps.at(-1)!;
      expect(judged.state).toBe("failed");
      expect(judged.failOn).toBe("P1");
      expect(judged.preExisting).toEqual([0]);
    } finally {
      await repo.cleanup();
    }
  });

  for (const message of [
    "Rate limited",
    "Invalid review findings: acme JSON Parse error",
    "ACP connection closed",
  ])
    test(`a reviewer that fails with "${message}" is a fault of the reviewer`, async () => {
      const repo = await originRepo({
        ".agents/closeout.yaml": policy([reviewItem("adversarial-review")], 5),
        ".agents/skills/adversarial-review/SKILL.md": SKILL,
      });
      let reviews = 0;
      const result = await runCloseoutGate({
        worktree: repo.dir,
        taskId: TASK,
        base: repo.base,
        head: repo.head,
        candidate: candidate(),
        pawsHome: repo.pawsHome,
        reviewer: {
          async review() {
            reviews += 1;
            throw new Error(message);
          },
        },
      });
      expect(result.outcome).toBe("blocked");
      expect(reviews).toBe(1);
      expect(result.reviewerFault).toBe(
        `reviewer failed for adversarial-review: ${message.startsWith("Invalid review findings") ? "review output unreadable: " : ""}${message}`,
      );
      await repo.cleanup();
    });

  test("a head with no commits beyond its base accepts without running the review", async () => {
    const repo = await originRepo({
      ".agents/closeout.yaml": policy([reviewItem("adversarial-review")]),
      ".agents/skills/adversarial-review/SKILL.md": SKILL,
    });
    let reviews = 0;
    try {
      const result = await runCloseoutGate({
        worktree: repo.dir,
        taskId: TASK,
        base: repo.head,
        head: repo.head,
        candidate: candidate(),
        pawsHome: repo.pawsHome,
        reviewer: {
          async review() {
            reviews += 1;
            throw new Error("unexpected review");
          },
        },
      });
      expect(result.outcome).toBe("accepted");
      expect(reviews).toBe(0);
      expect(result.decision?.items.find((item) => item.id === "adversarial-review")).toMatchObject(
        { state: "skipped", message: "no commits beyond base" },
      );
    } finally {
      await repo.cleanup();
    }
  });

  for (const [label, refused] of [
    [
      "the zod error",
      new ZodError([{ code: "custom", path: [], message: "Invalid input", input: undefined }]),
    ],
    [
      "the rejected command",
      new RunnerCommandRejectedError(
        "Paws built a review command the runner protocol refuses: command: Invalid input",
      ),
    ],
  ] as const) {
    test(`a review command the runner refuses with ${label} blocks once without a reviewer fault`, async () => {
      const repo = await originRepo({
        ".agents/closeout.yaml": policy([reviewItem("adversarial-review")], 5),
        ".agents/skills/adversarial-review/SKILL.md": SKILL,
      });
      let reviews = 0;
      try {
        const result = await runCloseoutGate({
          worktree: repo.dir,
          taskId: TASK,
          base: repo.base,
          head: repo.head,
          candidate: candidate(),
          pawsHome: repo.pawsHome,
          reviewer: {
            async review() {
              reviews += 1;
              throw refused;
            },
          },
        });
        expect(result.outcome).toBe("blocked");
        expect(reviews).toBe(1);
        expect(result.reviewerFault).toBeUndefined();
        expect(result.summary).toContain("Invalid input");
      } finally {
        await repo.cleanup();
      }
    });
  }

  test("an exhausted command still collects review evidence needed for bypass recovery", async () => {
    const repo = await originRepo({
      ".agents/closeout.yaml": policy([alwaysFail("test"), reviewItem("review")], 1),
      ".agents/skills/adversarial-review/SKILL.md": SKILL,
    });
    let reviews = 0;
    try {
      const input = {
        worktree: repo.dir,
        taskId: TASK,
        base: repo.base,
        head: repo.head,
        candidate: candidate(),
        pawsHome: repo.pawsHome,
        reviewer: {
          async review() {
            reviews += 1;
            return {
              session: "independent-reviewer",
              model: "codex",
              provider: "fixture",
              findings: [],
            };
          },
        },
      };
      const exhausted = await evaluateCandidate(input);
      expect(reviews).toBe(1);
      expect(exhausted.decision?.items.map((item) => [item.id, item.state])).toEqual([
        ["test", "exhausted"],
        ["review", "passed"],
      ]);
      const bypass = await evaluateCandidate({
        ...input,
        bypasses: [
          {
            questionId: "human-approval",
            taskId: TASK,
            base: repo.base,
            head: repo.head,
            policyDigest: exhausted.decision!.policy.digest!,
            checkIds: ["test"],
            actor: "pascal",
            reason: "Approved known command failure",
            at: 1,
          },
        ],
      });
      expect(bypass.outcome).toBe("accepted");
      expect(reviews).toBe(1);
    } finally {
      await repo.cleanup();
    }
  });

  test("concurrent failed reviews of one finding on one head count once", async () => {
    const repo = await originRepo({
      ".agents/closeout.yaml": policy([reviewItem("review")]).replace(
        "  scope: task",
        "  scope: task\n  maxFailedReviewAttempts: 12",
      ),
      ".agents/skills/adversarial-review/SKILL.md": SKILL,
    });
    try {
      const result = await evaluateCandidate({
        worktree: repo.dir,
        taskId: TASK,
        base: repo.base,
        head: repo.head,
        candidate: candidate(),
        pawsHome: repo.pawsHome,
        reviewer: {
          async review() {
            for (let round = 0; round < 3; round += 1) {
              expect(
                (
                  await addReview({
                    repo: repo.dir,
                    base: repo.base,
                    head: repo.head,
                    gate: "beforePR",
                    task: TASK,
                    itemId: "review",
                    candidate: candidate(),
                    evidenceDir: path.join(repo.pawsHome, "closeout/evidence", TASK),
                    reviewer: {
                      async review() {
                        return {
                          producer: { session: "concurrent", model: "codex", provider: "fixture" },
                          findings: [
                            {
                              severity: "P1",
                              location: "src/a.ts",
                              explanation: "Repeated",
                              evidence: "Reproduced",
                            },
                          ],
                          artifacts: [],
                        };
                      },
                    },
                  })
                ).ok,
              ).toBe(true);
            }
            return { session: "late-clean", model: "codex", provider: "fixture", findings: [] };
          },
        },
      });
      expect(result.decision?.decision).toBe("accepted");
      expect(result.decision?.items[0]).toMatchObject({ id: "review", state: "passed" });
    } finally {
      await repo.cleanup();
    }
  });

  test("stops when the policy retry limit is exhausted", async () => {
    const repo = await originRepo({
      ".agents/closeout.yaml": policy([alwaysFail("test")], 1),
    });
    const result = await runCloseoutGate({
      worktree: repo.dir,
      taskId: TASK,
      base: repo.base,
      head: repo.head,
      candidate: candidate(),
      pawsHome: repo.pawsHome,
      reviewer: throwingReviewer(),
    });
    expect(result.outcome).toBe("exhausted");
    expect(result.summary).toContain("exhausted");
    await repo.cleanup();
  });

  test("an audited retry baseline gives a fresh bounded round without deleting evidence", async () => {
    const repo = await originRepo({
      ".agents/closeout.yaml": policy([commandUntilOk("test")], 2),
    });
    try {
      const input = {
        worktree: repo.dir,
        taskId: TASK,
        base: repo.base,
        candidate: candidate(),
        pawsHome: repo.pawsHome,
        reviewer: throwingReviewer(),
      };
      expect((await runCloseoutGate(input)).decision?.items[0]?.state).toBe("failed");
      await exec("git", ["-C", repo.dir, "commit", "--allow-empty", "-m", "first round"]);
      const stale = await decideCloseoutGate(input);
      expect(stale.decision?.items[0]?.message).toContain("different candidate");
      expect((await runCloseoutGate(input)).decision?.items[0]?.state).toBe("exhausted");
      const baseline = await snapshotRetryBaseline(TASK, repo.pawsHome);
      expect(baseline).toHaveLength(2);
      await exec("git", ["-C", repo.dir, "commit", "--allow-empty", "-m", "second round"]);
      const second = await runCloseoutGate({ ...input, retryBaseline: baseline });
      expect(second.decision?.items[0]?.state).toBe("failed");
      const nextBaseline = await snapshotRetryBaseline(TASK, repo.pawsHome);
      expect(nextBaseline).toHaveLength(3);
      expect(nextBaseline).toEqual(expect.arrayContaining(baseline));
      await writeFile(path.join(repo.dir, "ok.txt"), "ok\n");
      await exec("git", ["-C", repo.dir, "add", "ok.txt"]);
      await exec("git", ["-C", repo.dir, "commit", "-m", "human-guided fix"]);
      expect((await runCloseoutGate(input)).outcome).toBe("exhausted");
      expect((await runCloseoutGate({ ...input, retryBaseline: nextBaseline })).outcome).toBe(
        "accepted",
      );
      expect((await snapshotRetryBaseline(TASK, repo.pawsHome)).length).toBeGreaterThan(3);
    } finally {
      await repo.cleanup();
    }
  });

  test("the record of a failed command has the end of what it printed, also when it is exhausted", async () => {
    const script =
      "console.log('x'.repeat(3e5));console.log('the cause');console.error('y\\n'.repeat(99));process.exitCode=1";
    const print = { ...alwaysFail("test"), exec: ["bun", "-e", script] };
    for (const attempts of [1, 3]) {
      const repo = await originRepo({ ".agents/closeout.yaml": policy([print], attempts) });
      try {
        const result = await runCloseoutGate({
          ...{ worktree: repo.dir, taskId: TASK, base: repo.base, head: repo.head },
          ...{ candidate: candidate(), pawsHome: repo.pawsHome, reviewer: throwingReviewer() },
        });
        expect(result.decision?.items[0]?.state).toBe(attempts === 1 ? "exhausted" : "failed");
        const [entry] = buildCheckRecord(result).checks;
        expect(entry?.output).toContain("the cause\ny\ny");
      } finally {
        await repo.cleanup();
      }
    }
  });

  test("without a decision the record says why", async () => {
    const result = await runCloseoutGate({
      ...{ worktree: "/", taskId: TASK, base: "main", head: "a".repeat(40) },
      ...{ candidate: candidate(), reviewer: throwingReviewer() },
    });
    expect(buildCheckRecord(result)).toMatchObject({
      ...{ message: "base and head must be commit ids", notes: [], checks: [] },
    });
  });

  test("a bypass is selected, audited and bound to task, base, head and policy", async () => {
    const repo = await originRepo({
      ".agents/closeout.yaml": policy([alwaysFail("first"), alwaysFail("second")], 1),
    });
    try {
      const input = {
        worktree: repo.dir,
        taskId: TASK,
        base: repo.base,
        head: repo.head,
        candidate: candidate(),
        pawsHome: repo.pawsHome,
        reviewer: throwingReviewer(),
      };
      const failed = await evaluateCandidate(input);
      const approval = {
        questionId: "question-1",
        taskId: TASK,
        base: repo.base,
        head: repo.head,
        policyDigest: failed.decision!.policy.digest!,
        checkIds: ["first"],
        actor: "pascal",
        reason: "Approved known failure for this candidate",
        at: 1,
      };
      const partial = await evaluateCandidate({ ...input, bypasses: [approval] });
      expect(partial.outcome).toBe("exhausted");
      expect(partial.bypasses).toHaveLength(1);
      const complete = { ...approval, checkIds: ["first", "second"] };
      const accepted = await runCloseoutGate({
        ...input,
        bypasses: [complete],
      });
      expect(accepted.outcome).toBe("accepted");
      expect(accepted.decision?.decision).not.toBe("accepted");
      expect(accepted.decision?.items.every((item) => item.state === "exhausted")).toBe(true);
      expect(accepted.summary).toContain("approved by pascal");
      expect(accepted.summary).toContain(complete.reason);
      expect(accepted.summary).toContain(complete.questionId);
      for (const mismatch of [
        { taskId: "ENG-999" },
        { base: "a".repeat(40) },
        { head: "b".repeat(40) },
        { policyDigest: "sha256:wrong" },
        { actor: " " },
        { reason: " " },
        { checkIds: ["missing"] },
      ]) {
        const result = await evaluateCandidate({
          ...input,
          bypasses: [{ ...complete, ...mismatch }],
        });
        expect(result.outcome).toBe("exhausted");
        expect(result.bypasses).toBeUndefined();
      }
    } finally {
      await repo.cleanup();
    }
  });

  test("an approved bypass closes the recorded round as accepted without running a check", async () => {
    const repo = await originRepo({
      ".agents/closeout.yaml": policy([alwaysFail("first"), alwaysFail("second")], 1),
    });
    try {
      const closed: string[] = [];
      const ran: string[] = [];
      const input = {
        worktree: repo.dir,
        taskId: TASK,
        base: repo.base,
        candidate: candidate(),
        pawsHome: repo.pawsHome,
        reviewer: throwingReviewer(),
      };
      const progress = (): CloseoutProgress => ({
        async begin() {},
        async step(_identity, step) {
          if (step.state === "running") ran.push(step.id);
        },
        async output() {},
        async finish(identity, decision) {
          closed.push(`${identity.head} ${decision}`);
        },
      });
      const failed = await runCloseoutGate({ ...input, progress: progress() });
      expect(closed.at(-1)).toBe(`${repo.head} exhausted`);
      closed.length = 0;
      expect(ran.toSorted()).toEqual(["first", "second"]);
      const bypass = (...checkIds: string[]) => ({
        ...input,
        progress: progress(),
        bypasses: [
          {
            questionId: "question-1",
            taskId: TASK,
            base: repo.base,
            head: repo.head,
            policyDigest: failed.decision!.policy.digest!,
            checkIds,
            actor: "pascal",
            reason: "Approved known failure for this candidate",
            at: 1,
          },
        ],
      });
      expect((await decideCloseoutGate(bypass("first"))).outcome).toBe("exhausted");
      expect(closed).toEqual([]);
      expect((await decideCloseoutGate(bypass("first", "second"))).outcome).toBe("accepted");
      expect(closed).toEqual([`${repo.head} accepted`]);
      expect(ran).toHaveLength(2);
    } finally {
      await repo.cleanup();
    }
  });

  test("setup faults retry once, then stop without spending fix rounds", async () => {
    const repo = await originRepo({
      ".agents/closeout.yaml": JSON.stringify({
        specVersion: "0.1",
        retry: { attempts_per_check: 5, fix_rounds_per_item: 3 },
        items: [alwaysPass("test")],
      }),
      ".agents/paws.yaml": "version: 1\nsetup: [{ id: install, run: exit 1, timeout: 30s }]\n",
    });
    try {
      const result = await runCloseoutGate({
        worktree: repo.dir,
        taskId: TASK,
        base: repo.base,
        candidate: candidate(),
        pawsHome: repo.pawsHome,
        reviewer: throwingReviewer(),
      });
      expect(result.outcome).toBe("exhausted");
      expect(result.fixAttempts).toBe(0);
      expect(result.decision?.items.find((item) => item.id === "install")?.message).toContain(
        "2 of 2",
      );
    } finally {
      await repo.cleanup();
    }
  });

  test("bypassing setup cannot approve commands that never ran", async () => {
    const repo = await originRepo({
      ".agents/closeout.yaml": JSON.stringify({
        specVersion: "0.1",
        retry: { maxFailedAttemptsPerItem: 1, scope: "task" },
        items: [alwaysPass("test")],
      }),
      ".agents/paws.yaml": "version: 1\nsetup: [{ id: install, run: exit 1, timeout: 30s }]\n",
    });
    try {
      const input = {
        worktree: repo.dir,
        taskId: TASK,
        base: repo.base,
        head: repo.head,
        candidate: candidate(),
        pawsHome: repo.pawsHome,
        reviewer: throwingReviewer(),
      };
      const failed = await evaluateCandidate(input);
      const approval = {
        questionId: "setup-question",
        taskId: TASK,
        base: repo.base,
        head: repo.head,
        policyDigest: failed.decision!.policy.digest!,
        checkIds: ["install"],
        actor: "pascal",
        reason: "Known setup failure",
        at: 1,
      };
      const result = await evaluateCandidate({ ...input, bypasses: [approval] });
      expect(result.outcome).toBe("blocked");
      expect(result.decision?.items.find((item) => item.id === "test")?.message).toBe(
        "setup failed",
      );
    } finally {
      await repo.cleanup();
    }
  });

  test("blocks when the worktree HEAD moves during review", async () => {
    const repo = await originRepo({
      ".agents/closeout.yaml": policy([reviewItem("adversarial-review")]),
      ".agents/skills/adversarial-review/SKILL.md": SKILL,
    });
    const result = await runCloseoutGate({
      worktree: repo.dir,
      taskId: TASK,
      base: repo.base,
      head: repo.head,
      candidate: candidate(),
      pawsHome: repo.pawsHome,
      reviewer: {
        async review() {
          await exec("git", ["-C", repo.dir, "commit", "--allow-empty", "-m", "moved"]);
          return { session: "codex-session", model: "codex", provider: "openai", findings: [] };
        },
      },
    });
    expect(result.outcome).toBe("blocked");
    expect(result.summary).toContain("HEAD changed");
    await repo.cleanup();
  });

  test("rejects a blank or oversized task id before running closeout", async () => {
    const repo = await originRepo({
      ".agents/closeout.yaml": policy([alwaysPass("test")]),
    });
    const blank = await runCloseoutGate({
      worktree: repo.dir,
      taskId: " ",
      base: repo.base,
      head: repo.head,
      candidate: candidate(),
      pawsHome: repo.pawsHome,
      reviewer: throwingReviewer(),
    });
    const huge = await runCloseoutGate({
      worktree: repo.dir,
      taskId: "x".repeat(257),
      base: repo.base,
      head: repo.head,
      candidate: candidate(),
      pawsHome: repo.pawsHome,
      reviewer: throwingReviewer(),
    });
    expect(blank.outcome).toBe("invalid");
    expect(huge.outcome).toBe("invalid");
    await repo.cleanup();
  });

  test("blocks a malformed policy and does not ask for a fix", async () => {
    const repo = await originRepo({
      ".agents/closeout.yaml": 'specVersion: "0.1"\nitems: [\n',
    });
    const result = await runCloseoutGate({
      worktree: repo.dir,
      taskId: TASK,
      base: repo.base,
      head: repo.head,
      candidate: candidate(),
      pawsHome: repo.pawsHome,
      reviewer: throwingReviewer(),
    });
    expect(result.outcome).toBe("blocked");
    expect(result.summary).toContain("closeout.yaml");
    await repo.cleanup();
  });

  test("the reviewer gets base and head, and no rendered skill, diff or scope prompt", async () => {
    const requests: ReviewRequest[] = [];
    for (const extra of [[], ["scope: diff"]]) {
      const repo = await originRepo({
        ".agents/closeout.yaml": policy([{ ...reviewItem("review"), extra }]),
        ".agents/skills/adversarial-review/SKILL.md": SKILL,
      });
      try {
        const evaluation = await evaluateCandidate({
          worktree: repo.dir,
          taskId: TASK,
          base: repo.base,
          head: repo.head,
          candidate: candidate(),
          pawsHome: repo.pawsHome,
          reviewer: {
            async review(request) {
              requests.push(request);
              return { session: "codex-session", model: "codex", provider: "openai", findings: [] };
            },
          },
        });
        expect(evaluation.outcome).toBe("accepted");
        expect(requests.at(-1)).toMatchObject({ base: repo.base, head: repo.head });
      } finally {
        await repo.cleanup();
      }
    }
    expect(requests).toHaveLength(2);
    for (const request of requests) {
      expect(request.prompt).toBeUndefined();
      expect(JSON.stringify(request)).not.toContain(SKILL);
    }
  });

  test("a review setting the policy schema does not know blocks the policy", async () => {
    const repo = await originRepo({
      ".agents/closeout.yaml": policy([{ ...reviewItem("review"), extra: ["scope: everything"] }]),
      ".agents/skills/adversarial-review/SKILL.md": SKILL,
    });
    try {
      const evaluation = await evaluateCandidate({
        worktree: repo.dir,
        taskId: TASK,
        base: repo.base,
        head: repo.head,
        candidate: candidate(),
        pawsHome: repo.pawsHome,
        reviewer: throwingReviewer(),
      });
      expect(evaluation.outcome).toBe("blocked");
    } finally {
      await repo.cleanup();
    }
  });

  test("a change under minChangedLines skips the review and a larger one runs it", async () => {
    const repo = await originRepo({
      ".agents/closeout.yaml": policy([{ ...reviewItem("review"), extra: ["minChangedLines: 5"] }]),
      ".agents/skills/adversarial-review/SKILL.md": SKILL,
    });
    const commit = async (lines: number) => {
      await writeFile(
        path.join(repo.dir, "change.txt"),
        `${Array.from({ length: lines }, (_, line) => `line ${line}`).join("\n")}\n`,
      );
      await exec("git", ["-C", repo.dir, "add", "change.txt"]);
      await exec("git", ["-C", repo.dir, "commit", "-m", `${lines} lines`]);
      return (await exec("git", ["-C", repo.dir, "rev-parse", "HEAD"])).stdout.trim();
    };
    let reviews = 0;
    const evaluate = (head: string) =>
      evaluateCandidate({
        worktree: repo.dir,
        taskId: TASK,
        base: repo.base,
        head,
        candidate: candidate(),
        pawsHome: repo.pawsHome,
        reviewer: {
          async review() {
            reviews += 1;
            return { session: "codex-session", model: "codex", provider: "openai", findings: [] };
          },
        },
      });
    try {
      const small = await evaluate(await commit(4));
      expect(small.outcome).toBe("accepted");
      expect(small.decision?.items).toEqual([
        {
          id: "review",
          kind: "review",
          state: "skipped",
          message: "4 changed lines, under minChangedLines 5",
        },
      ]);
      expect(reviews).toBe(0);
      const large = await evaluate(await commit(9));
      expect(large.outcome).toBe("accepted");
      expect(large.decision?.items[0]?.state).toBe("passed");
      expect(reviews).toBe(1);
    } finally {
      await repo.cleanup();
    }
  });

  for (const parallel of [false, true]) {
    test(`a ${parallel ? "parallel" : "sequential"} review ${parallel ? "runs while" : "waits for"} the command checks`, async () => {
      const flags = await mkdtemp(path.join(tmpdir(), "paws-review-flag-"));
      const flag = path.join(flags, "review-started");
      const wait = `const fs = require('node:fs'); for (let i = 0; i < 60 && !fs.existsSync('${flag}'); i++) Bun.sleepSync(50); if (!fs.existsSync('${flag}')) process.exit(1)`;
      const repo = await originRepo({
        ".agents/closeout.yaml": policy([
          { id: "test", kind: "command", exec: ["bun", "-e", wait], timeoutSeconds: 30 },
          { ...reviewItem("review"), extra: parallel ? ["parallel: true"] : [] },
        ]),
        ".agents/skills/adversarial-review/SKILL.md": SKILL,
      });
      const head = repo.head;
      const states: string[] = [];
      try {
        const evaluation = await evaluateCandidate({
          worktree: repo.dir,
          taskId: TASK,
          base: repo.base,
          head,
          candidate: candidate(),
          pawsHome: repo.pawsHome,
          progress: {
            async begin() {},
            async step(_identity, step) {
              if (step.kind === "review") states.push(step.state);
            },
            async output() {},
            async finish() {},
          },
          reviewer: {
            async review() {
              await writeFile(flag, "started\n");
              return { session: "codex-session", model: "codex", provider: "openai", findings: [] };
            },
          },
        });
        expect(
          evaluation.outcome,
          JSON.stringify({
            error: evaluation.error,
            message: evaluation.decision?.message,
            items: evaluation.decision?.items.map(({ id, state, message }) => ({
              id,
              state,
              message,
            })),
            states,
          }),
        ).toBe(parallel ? "accepted" : "rejected");
        if (parallel) {
          expect(states[0]).toBe("running");
          expect(states).not.toContain("pending");
          expect(states.at(-1)).toBe("passed");
        }
      } finally {
        await repo.cleanup();
        await rm(flags, { recursive: true, force: true });
      }
    }, 20_000);
  }

  test("createCloseoutGate maps an accepted run onto the foundation verdict", async () => {
    const repo = await originRepo({
      ".agents/closeout.yaml": policy([alwaysPass("test")]),
    });
    const gate = createCloseoutGate({
      candidate: candidate(),
      reviewer: throwingReviewer(),
      pawsHome: repo.pawsHome,
    });
    const verdict = await gate.run({
      taskId: TASK,
      worktree: repo.dir,
      baseSha: repo.head,
      headSha: repo.head,
    });
    expect(verdict.decision).toBe("accepted");
    expect(verdict.exhausted).toBe(false);
    await repo.cleanup();
  });

  test("does not pass github or ssh credentials to a closeout command", async () => {
    const repo = await originRepo({
      ".agents/closeout.yaml": policy([
        {
          id: "env",
          kind: "command",
          gate: "beforePR",
          exec: [
            "bun",
            "-e",
            "if (process.env.GITHUB_TOKEN || process.env.SSH_AUTH_SOCK) process.exit(1)",
          ],
          timeoutSeconds: 30,
        },
      ]),
    });
    const previousToken = process.env.GITHUB_TOKEN;
    const previousSsh = process.env.SSH_AUTH_SOCK;
    process.env.GITHUB_TOKEN = "ghs_should_not_leak";
    process.env.SSH_AUTH_SOCK = "/tmp/agent-ssh";
    let result;
    try {
      result = await runCloseoutGate({
        worktree: repo.dir,
        taskId: TASK,
        base: repo.base,
        head: repo.head,
        candidate: candidate(),
        pawsHome: repo.pawsHome,
        reviewer: throwingReviewer(),
      });
    } finally {
      if (previousToken === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = previousToken;
      if (previousSsh === undefined) delete process.env.SSH_AUTH_SOCK;
      else process.env.SSH_AUTH_SOCK = previousSsh;
    }
    expect(result.outcome).toBe("accepted");
    await repo.cleanup();
  });
});

function candidate() {
  return { session: "impl-session", model: "claude", provider: "anthropic" };
}

function throwingReviewer(): Reviewer {
  return {
    async review() {
      throw new Error("reviewer should not be called");
    },
  };
}

function policy(items: unknown[], maxFailedAttempts = 3): string {
  return [
    'specVersion: "0.1"',
    "retry:",
    `  maxFailedAttemptsPerItem: ${maxFailedAttempts}`,
    "  scope: task",
    "items:",
    ...items.flatMap((item) => yamlItem(item as Record<string, unknown>)),
    "",
  ].join("\n");
}

function yamlItem(item: Record<string, unknown>): string[] {
  const lines = [
    `  - id: ${String(item.id)}`,
    `    kind: ${String(item.kind)}`,
    "    gate: beforePR",
  ];
  if (item.kind === "command") {
    const execArgs = item.exec as string[];
    lines.push(
      `    exec: [${execArgs.map((arg) => JSON.stringify(arg)).join(", ")}]`,
      `    timeoutSeconds: ${String(item.timeoutSeconds)}`,
    );
  }
  if (item.kind === "review") {
    lines.push(
      `    skill: ${String(item.skill)}`,
      "    independence:",
      "      differentSession: true",
      "      differentModel: true",
      "    failOn: P1",
      ...((item.extra as string[] | undefined) ?? []).map((line) => `    ${line}`),
    );
  }
  return lines;
}

function commandUntilOk(id: string) {
  return {
    id,
    kind: "command",
    gate: "beforePR",
    exec: ["bun", "-e", "if (!require('node:fs').existsSync('ok.txt')) process.exit(1)"],
    timeoutSeconds: 30,
  };
}

function alwaysFail(id: string) {
  return {
    id,
    kind: "command",
    gate: "beforePR",
    exec: ["bun", "-e", "process.exit(1)"],
    timeoutSeconds: 30,
  };
}

function alwaysPass(id: string) {
  return {
    id,
    kind: "command",
    gate: "beforePR",
    exec: ["bun", "-e", "process.exit(0)"],
    timeoutSeconds: 30,
  };
}

function reviewItem(id: string) {
  return {
    id,
    kind: "review",
    skill: ".agents/skills/adversarial-review/SKILL.md",
  };
}

async function originRepo(files: Record<string, string>): Promise<{
  root: string;
  dir: string;
  base: string;
  head: string;
  pawsHome: string;
  cleanup: () => Promise<void>;
}> {
  const root = await mkdtemp(path.join(tmpdir(), "paws-closeout-"));
  const bare = path.join(root, "origin.git");
  const dir = path.join(root, "repo");
  const pawsHome = path.join(root, "paws");
  await mkdir(pawsHome);
  await exec("git", ["init", "--bare", "-b", "main", bare]);
  await exec("git", ["clone", bare, dir]);
  await exec("git", ["-C", dir, "config", "user.email", "paws-test@example.com"]);
  await exec("git", ["-C", dir, "config", "user.name", "Paws Test"]);
  await exec("git", ["-C", dir, "config", "commit.gpgsign", "false"]);
  for (const [name, body] of Object.entries(files)) {
    const target = path.join(dir, name);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, body);
  }
  await exec("git", ["-C", dir, "add", "."]);
  await exec("git", ["-C", dir, "commit", "-m", "init"]);
  await exec("git", ["-C", dir, "push", "origin", "HEAD:main"]);
  const base = (await exec("git", ["-C", dir, "rev-parse", "HEAD"])).stdout.trim();
  await exec("git", ["-C", dir, "commit", "--allow-empty", "-m", "task"]);
  await exec("git", ["-C", dir, "push", "origin", "HEAD:main"]);
  const { stdout } = await exec("git", ["-C", dir, "rev-parse", "HEAD"]);
  return {
    root,
    dir,
    base,
    head: stdout.trim(),
    pawsHome,
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

test("verify receipts bind the candidate, stage version and current scenario, even after restart", async () => {
  const repo = await originRepo({
    ".agents/closeout.yaml": policy([{ kind: "flow", id: "verify-flow" }]).replace(
      "kind: flow",
      "kind: flow\n    config: {browser: web}",
    ),
  });
  try {
    let calls = 0;
    let scenario = "one";
    let version = "1";
    let edit = false;
    const registry: import("../closeout-spec").VerifyStages = {
      receipts: memoryReceipts(),
      async resolve(id, config) {
        expect(id).toBe("flow");
        expect(config).toEqual({ browser: "web" });
        return {
          displayName: "Check flow",
          implementationVersion: version,
          inputDigests: { scenario },
          async run() {
            calls++;
            if (edit) scenario = "late";
            return { kind: "pass", evidence: [] };
          },
        };
      },
    };
    const input = {
      worktree: repo.dir,
      taskId: TASK,
      base: repo.base,
      head: repo.head,
      candidate: candidate(),
      pawsHome: repo.pawsHome,
      reviewer: throwingReviewer(),
      verifyStages: registry,
    };
    expect((await runCloseoutGate({ ...input, verifyStages: undefined })).outcome).toBe("blocked");
    expect((await decideCloseoutGate(input)).outcome).toBe("blocked");
    expect((await runCloseoutGate(input)).outcome).toBe("accepted");
    expect((await runCloseoutGate(input)).outcome).toBe("accepted");
    expect((await decideCloseoutGate(input)).outcome).toBe("accepted");
    expect(calls).toBe(1);
    scenario = "two";
    expect((await decideCloseoutGate(input)).outcome).toBe("blocked");
    expect((await runCloseoutGate(input)).outcome).toBe("accepted");
    version = "2";
    expect((await runCloseoutGate(input)).outcome).toBe("accepted");
    expect(calls).toBe(3);
    await exec("git", ["-C", repo.dir, "commit", "--allow-empty", "-m", "revised"]);
    input.head = (await exec("git", ["-C", repo.dir, "rev-parse", "HEAD"])).stdout.trim();
    edit = true;
    expect((await runCloseoutGate(input)).decision?.items[0]?.state).toBe("stale");
    edit = false;
    expect((await runCloseoutGate(input)).outcome).toBe("accepted");
    expect(calls).toBe(5);
  } finally {
    await repo.cleanup();
  }
});

test("a passing verify stage cannot override a failing required command", async () => {
  const repo = await originRepo({
    ".agents/closeout.yaml": policy([
      { kind: "flow", id: "verify-flow" },
      { kind: "command", id: "required", exec: ["false"], timeoutSeconds: 10 },
    ]).replace("kind: flow", "kind: flow\n    config: {}"),
  });
  try {
    const result = await evaluateCandidate({
      worktree: repo.dir,
      taskId: TASK,
      base: repo.base,
      head: repo.head,
      candidate: candidate(),
      pawsHome: repo.pawsHome,
      reviewer: throwingReviewer(),
      verifyStages: {
        receipts: memoryReceipts(),
        async resolve() {
          return {
            displayName: "Flow",
            implementationVersion: "1",
            inputDigests: { scenario: "one" },
            async run() {
              return { kind: "pass", evidence: [] };
            },
          };
        },
      },
    });
    expect(result.decision?.items.map((item) => item.state)).toEqual(["passed", "failed"]);
    expect(result.outcome).toBe("rejected");
  } finally {
    await repo.cleanup();
  }
});

test("a missing point reaches the fix handoff and settling rejudges the stored review", async () => {
  const repo = await originRepo({
    ".agents/closeout.yaml": policy([{ ...reviewItem("review"), extra: ["issueMatch: block"] }]),
    ".agents/skills/adversarial-review/SKILL.md": SKILL,
  });
  try {
    const hash = "a".repeat(64);
    let settled = false;
    const input = {
      worktree: repo.dir,
      taskId: TASK,
      base: repo.base,
      head: repo.head,
      candidate: candidate(),
      pawsHome: repo.pawsHome,
      acceptanceJudgement: async () => ({
        hash,
        points: [{ id: "p", text: "Retry after a timeout", settled }],
      }),
      reviewer: {
        async review() {
          return {
            ...candidate(),
            model: "gpt-other",
            provider: "openai",
            session: "review-session",
            findings: [],
            issueMatch: {
              hash,
              points: [
                { id: "p", verdict: "missing" as const, reason: "The timeout aborts immediately." },
              ],
              notChecked: 0,
              notAskedFor: [],
            },
          };
        },
      },
    };
    const result = await runCloseoutGate(input);
    expect(result.handoff).toContain("Retry after a timeout");
    expect(result.handoff).toContain("The timeout aborts immediately.");
    settled = true;
    expect((await decideCloseoutGate({ ...input, reviewer: throwingReviewer() })).outcome).toBe(
      "accepted",
    );
    settled = false;
    expect(
      (await decideCloseoutGate({ ...input, reviewer: throwingReviewer() })).decision?.decision,
    ).toBe("rejected");
  } finally {
    await repo.cleanup();
  }
});

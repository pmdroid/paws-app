import { askedQuestions, attachTestWork, type TestIssue } from "./start-work";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test } from "bun:test";
import { candidateRef, mirrorPath, runAgent, type RunAgentOptions } from "../src/acp";
import {
  SavedWorkNotOnBranch,
  SavedWorkRewritten,
  systemClock,
  type CheckRecord,
} from "../src/core";
import {
  JobLoop,
  OutboxDispatcher,
  getCheckRecordSteps,
  getWorkItem,
  listCloseoutRecoveries,
  listWorkItems,
  saveCheckpoint,
  saveCheckRecordSteps,
} from "../src/db";
import { createRepositoryGit } from "../src/loop";
import { restartCandidateFrom } from "../src/runner-backend";
import { emptyReview, repoLayout, stateOfPg, tickWithRestartsPg, writeOk } from "./e2e-harness";
import { workspaceAdmission } from "./fake-workspace";
import { tempStore } from "./pglite";

const fakeAgent = new URL("../src/acp/testing/fake-agent.ts", import.meta.url).pathname;
const tip = "b".repeat(40);
const issue: TestIssue = { id: "issue", identifier: "ENG-7", title: "Ok" };

const checked: CheckRecord = {
  ...{ commit: "", base: "c".repeat(40), result: "accepted", notes: [] },
  checks: [{ id: "test", name: "test", kind: "command", result: "passed", note: "exited 0" }],
};

const rewrittenCase = {
  name: "a rewritten work branch",
  body: "The saved work branch was rewritten.",
  options: [`Continue from ${tip.slice(0, 7)}`, "Start over from main"],
  causes: [{ cause: "branch_rewritten", causeCommit: tip }],
  error: () => new SavedWorkRewritten("paws/eng-7", "a".repeat(40), tip),
};
const notOnBranchCase = {
  name: "a branch that lost the saved work to a push Paws didn't make",
  body: "ENG-7 can't continue: paws/eng-7 now ends at bbbbbbb, which Paws did not push",
  options: ["Continue from the branch tip", "Stop"],
  causes: [],
  error: () => new SavedWorkNotOnBranch("paws/eng-7", "a".repeat(40), tip),
};
for (const [answer, restartFrom, kind] of [
  [`Continue from ${tip.slice(0, 7)}`, { tip }, rewrittenCase],
  ["Start over from main", "main", rewrittenCase],
  ["Continue from the branch tip", { tip }, notOnBranchCase],
  ["Stop", null, notOnBranchCase],
] as const)
  test(`${kind.name} asks once instead of failing, and ${answer} answers it`, async () => {
    const layout = await repoLayout("paws-rewritten-");
    const { db, close } = await tempStore();
    const jobs = new JobLoop(db, systemClock);
    const outbox = new OutboxDispatcher(db, systemClock);
    let restarted: unknown;
    let sequence = 0;
    let starts = 0;
    const orchestrator = attachTestWork({
      store: db,
      issues: [issue],
      admission: workspaceAdmission(db),
      jobs,
      outbox,
      pawsRoot: layout.pawsRoot,
      home: layout.home,
      repositories: [{ owner: "acme", repo: "widgets", remoteUrl: layout.bare }],
      retryBaseMs: 10,
      remoteExecution: {
        agentForItem: (itemId) => async (options: RunAgentOptions) => {
          if (options.prepareOnly) return runAgent(options);
          const checkpoint = (await getWorkItem(db, itemId))?.checkpoint;
          if (checkpoint?.restartFrom) {
            restarted = checkpoint.restartFrom;
            return new Promise<never>((_resolve, reject) =>
              options.signal?.addEventListener("abort", () => reject(new Error("stopped"))),
            );
          }
          await saveCheckpoint(db, itemId, { phase: "running", wipCommit: "a".repeat(40) });
          const record = { ...checked, commit: "a".repeat(40) };
          await db.run((q) => saveCheckRecordSteps(q, { itemId, record, now: 1 }));
          starts++;
          throw new Error("restore", { cause: kind.error() });
        },
      },
      launch(input) {
        const script = path.join(layout.root, `rewritten-${++sequence}.json`);
        const steps =
          input.purpose === "review"
            ? emptyReview().steps
            : [writeOk(input.worktree), { type: "end", stopReason: "end_turn" }];
        const model = `test-${input.role === "reviewer" ? "codex" : "claude"}-model`;
        writeFileSync(script, JSON.stringify({ model, steps }));
        return { command: process.execPath, args: [fakeAgent, "", script], env: process.env };
      },
    });
    let ticking: Promise<unknown> | null = null;
    const until = async (done: () => Promise<boolean>) => {
      for (let deadline = Date.now() + 60_000; Date.now() < deadline && !(await done());) {
        ticking ??= tickWithRestartsPg(jobs, orchestrator, db).finally(() => (ticking = null));
        await Promise.race([ticking, Bun.sleep(100)]);
        await outbox.tick();
      }
    };
    try {
      await orchestrator.startIssue();
      await until(async () => (await askedQuestions(db)).length > 0);
      expect(await stateOfPg(db, "ENG-7")).toBe("awaiting_input");
      expect(await askedQuestions(db)).toHaveLength(1);
      expect(starts).toBe(1);
      expect((await askedQuestions(db))[0]!.body).toStartWith(kind.body);
      expect((await askedQuestions(db))[0]!.options).toEqual([...kind.options]);
      const itemId = (await listWorkItems(db))[0]!.id;
      expect(await listCloseoutRecoveries(db, itemId)).toMatchObject([...kind.causes]);
      // Why: No checks ran for this question, so what they found before still holds.
      expect(await db.run((q) => getCheckRecordSteps(q, itemId, "a".repeat(40)))).toMatchObject({
        result: "accepted",
        checks: checked.checks,
      });
      expect(await orchestrator.answerQuestion(answer)).toBe("answered");
      if (restartFrom === null) {
        await until(async () => (await stateOfPg(db, "ENG-7")) === "failed");
        expect(await stateOfPg(db, "ENG-7")).toBe("failed");
        expect(starts).toBe(1);
        return;
      }
      await until(async () => restarted !== undefined);
      expect(restarted).toEqual(restartFrom);
    } finally {
      await orchestrator.shutdown().catch(() => undefined);
      await close();
      await layout.cleanup();
    }
  }, 90_000);

test("each answer restores the matching tree", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "paws-rewritten-"));
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=F", "-c", "user.email=f@example.invalid", ...args], {
      env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: "1" },
    })
      .toString()
      .trim();
  const commit = (work: string, file: string) => {
    writeFileSync(path.join(work, file), file);
    git("-C", work, "add", ".");
    git("-C", work, "commit", "-q", "-m", file);
    return git("-C", work, "rev-parse", "HEAD");
  };
  try {
    const work = path.join(root, "work");
    const github = path.join(root, "github.git");
    git("init", "-q", "-b", "main", work);
    const main = commit(work, "a.txt");
    const rewritten = commit(work, "c.txt");
    git("clone", "-q", "--bare", work, github);
    git("--git-dir", github, "update-ref", "refs/heads/paws/eng-7", rewritten);
    const mirror = mirrorPath(root, "acme", "widgets");
    git("clone", "-q", "--bare", work, mirror);
    git("--git-dir", mirror, "update-ref", "refs/paws/upstream-main", main);
    const ref = candidateRef("display-item");
    const signal = new AbortController().signal;
    const branch = "paws/eng-7";
    const networkGit = createRepositoryGit({
      remoteUrl: github,
      pushBranch: branch,
      signal,
      token: async () => {
        throw new Error("Unexpected token request");
      },
      assert: async () => {},
      onCleanupFailure: () => {},
    });
    const input = { mirror, ref, branch, remoteUrl: github, networkGit, signal };
    git("--git-dir", mirror, "update-ref", ref, main);
    const restart = (from: { tip: string } | "main") =>
      restartCandidateFrom({ ...input, from, base: main });
    expect(await restart({ tip: rewritten })).toEqual({ start: rewritten, base: main });
    expect(git("--git-dir", mirror, "ls-tree", "--name-only", ref)).toBe("a.txt\nc.txt");
    await expect(restart({ tip: main })).rejects.toThrow(
      "Fetched runner candidate does not match.",
    );
    expect(await restart("main")).toEqual({ start: main, base: main });
    expect(git("--git-dir", mirror, "ls-tree", "--name-only", ref)).toBe("a.txt");
    expect(git("--git-dir", github, "rev-parse", "refs/heads/paws/eng-7")).toBe(main);
    git("--git-dir", mirror, "update-ref", "refs/paws/upstream-main", rewritten);
    const target = `refs/heads/${branch}`;
    const lease = `--force-with-lease=${target}:${main}`;
    const push = networkGit(["-C", mirror, "push", lease, "--", github, `${rewritten}:${target}`]);
    await expect(push).rejects.toThrow("only allowed for a non-fast-forward");
    expect(await restart("main")).toEqual({ start: rewritten, base: rewritten });
    expect(git("--git-dir", github, "rev-parse", "refs/heads/paws/eng-7")).toBe(rewritten);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

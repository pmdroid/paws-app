import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { worktreePath } from "../src/acp";
import { systemClock } from "../src/core";
import {
  JobLoop,
  OutboxDispatcher,
  blockConversation,
  getConversationSteps,
  getWorkItem,
} from "../src/db";
import { itemPathId } from "../src/loop";
import { tickWithRestartsPg as tickWithRestarts } from "./e2e-harness";
import { tempHome } from "./helpers";
import { tempStore } from "./pglite";
import { attachTestWork, testIssue } from "./start-work";
import { waitFor } from "./wait-for";

const agent = new URL("./fixtures/brief-agent.ts", import.meta.url).pathname;
/* Why: The fixture agents never answer a cancel, so the default 2 s grace is only wall-clock wait
 * before the SIGKILL these tests check, paid once to cancel and again in teardown.
 */
const CANCEL_GRACE_MS = 250;
const policy = `specVersion: "0.1"
retry:
  maxFailedAttemptsPerItem: 3
  scope: task
items:
  - id: conversation-review
    kind: review
    gate: beforePR
    skill: .agents/skills/review/SKILL.md
    independence:
      differentSession: true
      differentModel: true
    failOn: P1
`;

async function fixture(hang: "implement" | "review" | null) {
  const root = tempHome();
  const pawsRoot = join(root, "paws");
  const source = join(root, "source");
  const evidence = join(root, "prompts.jsonl");
  const descendant = `${evidence}.descendant`;
  mkdirSync(pawsRoot);
  mkdirSync(join(source, ".agents", "skills", "review"), { recursive: true });
  writeFileSync(join(source, ".agents", "closeout.yaml"), policy);
  writeFileSync(
    join(source, ".agents", "skills", "review", "SKILL.md"),
    "Review supplied instructions.",
  );
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      ["-C", source, "-c", "user.name=Paws Test", "-c", "user.email=paws@example.com", ...args],
      { stdio: "pipe" },
    );
  git("init", "-b", "main");
  git("add", ".");
  git("commit", "-m", "Seed");
  const { db, close } = await tempStore();
  let didHang = false;
  const starts: string[] = [];
  const attach = () => {
    const jobs = new JobLoop(db, systemClock);
    const orchestrator = attachTestWork({
      store: db,
      jobs,
      outbox: new OutboxDispatcher(db, systemClock),
      issues: [
        testIssue("ENG-1", {
          title: "Conversation",
          description: "Required output: `INITIAL-fixed`",
        }),
      ],
      pawsRoot,
      home: root,
      repositories: [{ owner: "acme", repo: "widgets", remoteUrl: source }],
      launch: (input) => {
        const behavior = input.purpose === hang && !didHang ? "hang" : "";
        if (behavior) didHang = true;
        starts.push(input.purpose);
        return {
          command: process.execPath,
          args: [agent, input.purpose, evidence, input.role, behavior],
          env: process.env,
          cancelGraceMs: CANCEL_GRACE_MS,
        };
      },
    });
    return { jobs, orchestrator };
  };
  let attached = attach();
  return {
    db,
    pawsRoot,
    starts,
    get orchestrator() {
      return attached.orchestrator;
    },
    tick: () => tickWithRestarts(attached.jobs, attached.orchestrator, db),
    reopen() {
      attached = attach();
    },
    hung: () =>
      waitFor(
        () =>
          prompts().some((row) => row.purpose === hang) &&
          (hang !== "implement" || existsSync(descendant)),
        { timeoutMs: 12_000 },
      ),
    descendantRuns: () => running(Number(readFileSync(descendant, "utf8"))),
    prompts,
    async close() {
      await attached.orchestrator.shutdown();
      await close();
    },
  };

  function prompts(): { purpose: string; prompt: string }[] {
    if (!existsSync(evidence)) return [];
    return readFileSync(evidence, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { purpose: string; prompt: string });
  }
}

function running(pid: number): boolean {
  if (process.platform === "linux") {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      return !["Z", "X"].includes(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0]!);
    } catch {
      return false;
    }
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("a pause ends the agent and everything it started, and a resume after a restart keeps its public context", async () => {
  const f = await fixture("implement");
  try {
    const { id } = await f.orchestrator.startIssue();
    const first = f.tick();
    await f.hung();
    expect(await f.orchestrator.pauseItem(id)).toBe(true);
    await first;
    const paused = (await getWorkItem(f.db, id))!;
    expect(paused.state).toBe("paused");
    expect(f.descendantRuns()).toBe(false);
    const { entries } = await f.db.run((q) => getConversationSteps(q, id));
    expect(entries).toContain("PUBLIC_OBSERVATION");
    expect(entries).not.toContain("PRIVATE_HIDDEN");
    expect(await f.tick()).toBeNull();
    expect(f.starts.filter((purpose) => purpose === "implement")).toHaveLength(1);

    f.reopen();
    expect(await f.orchestrator.resumeItem(id)).toBe(true);
    await f.tick();
    expect((await getWorkItem(f.db, id))?.state).toBe("merge_queue");
    const { prompt } = f
      .prompts()
      .filter((row) => row.purpose === "implement")
      .at(-1)!;
    expect(prompt).toContain("Required output: `INITIAL-fixed`");
    expect(prompt).toContain("PUBLIC_OBSERVATION");
    expect(prompt).toContain("PUBLIC_TOOL_RESULT");
    expect(prompt).not.toContain("PRIVATE_HIDDEN");
    expect(existsSync(join(worktreePath(f.pawsRoot, itemPathId(paused)), "old-writes.txt"))).toBe(
      true,
    );
  } finally {
    await f.close();
  }
}, 30_000);

test("shutdown joins active writers before the database can close", async () => {
  const f = await fixture("implement");
  try {
    const { id } = await f.orchestrator.startIssue();
    const tick = f.tick();
    await f.hung();
    await f.orchestrator.shutdown();
    await tick;
    expect(f.descendantRuns()).toBe(false);
    expect((await getWorkItem(f.db, id))?.state).toBe("running");
  } finally {
    await f.close();
  }
}, 15_000);

test("shutdown retains a queued start without allowing a new writer", async () => {
  const f = await fixture(null);
  try {
    const { id } = await f.orchestrator.startIssue();
    await f.orchestrator.shutdown();
    await f.tick();
    expect(f.starts).toEqual([]);
    expect((await getWorkItem(f.db, id))?.state).toBe("queued");
    expect(
      await f.db.run((q) =>
        q.all(
          q.orm
            .select({ status: q.t.job.status })
            .from(q.t.job)
            .where(eq(q.t.job.queue, "item.start")),
        ),
      ),
    ).toEqual([{ status: "pending" }]);
  } finally {
    await f.close();
  }
});

test.each(["shutdown", "interrupt"] as const)(
  "durable failed cleanup fences %s after the live owner is gone and Paws restarts",
  async (operation) => {
    const f = await fixture(null);
    try {
      const { id } = await f.orchestrator.startIssue();
      await blockConversation(f.db, id, Date.now());
      f.reopen();
      await expect(
        operation === "shutdown" ? f.orchestrator.shutdown() : f.orchestrator.interruptItem(id),
      ).rejects.toThrow("ACP process cleanup could not be verified");
      expect((await f.db.run((q) => getConversationSteps(q, id))).blocked).toBe(true);
    } finally {
      await f.db.run((q) => q.exec(q.orm.delete(q.t.linearConversation)));
      await f.close();
    }
  },
);

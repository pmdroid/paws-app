import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { git } from "../src/acp";
import { JOB_KIND, renderSubIssue, systemClock, type SubIssueSections } from "../src/core";
import {
  JobLoop,
  OutboxDispatcher,
  beginImplementRun,
  getPlanProposal,
  getTaskMode,
  getWorkItem,
  listJobs,
  listWorkItems,
  type Db,
} from "../src/db";
import { parsePlanResult, planDecision, type AgentLaunch } from "../src/loop";
import { proposePlanSteps } from "../src/loop/plan-steps";
import { findOpenQuestion, getQuestion } from "../src/questions";
import { workspaceAdmission } from "./fake-workspace";
import { tempHome } from "./helpers";
import { tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";
import { attachTestWork, postedTexts, testIssue, TEST_STARTER } from "./start-work";

const sections = [
  {
    title: "Add the plan task mode",
    problem: "Paws needs to return plan for requests to split work.",
    acceptance: ["Closeout test passes with plan fixtures"],
    blockedBy: [],
  },
  {
    title: "File approved sub-issues",
    problem: "Approved drafts need to be filed under the parent.",
    acceptance: ["Closeout test passes", "Screenshot of the filed sub-issues"],
    blockedBy: [0],
  },
  {
    title: "Record the smoke run",
    problem: "The plan outcome needs a smoke test.",
    acceptance: ["docs/smoke-test.md lists the plan outcome"],
    blockedBy: [0, 1],
  },
].map((entry) => ({
  ...entry,
  evidence: "The plan fixture exercises these three steps.",
  change: [`decided: ${entry.title}.`],
  hardCases: "A duplicate reply must be idempotent.",
  leaveAlone: "The parent issue's existing sub-issues.",
  sizeBudget: 200,
}));
const drafts = sections.map((entry) => ({
  title: entry.title,
  description: renderSubIssue(entry),
  acceptanceCriteria: entry.acceptance,
  blockedBy: entry.blockedBy,
}));

const planMessage = (subIssues: readonly (SubIssueSections & { blockedBy: number[] })[]) =>
  `Three steps, each one pull request.\n\n\`\`\`json\n${JSON.stringify({ subIssues })}\n\`\`\``;

test("a plan turn's message yields its summary and validated drafts", () => {
  expect(parsePlanResult(planMessage(sections))).toEqual({
    summary: "Three steps, each one pull request.",
    drafts,
  });
  expect(() => parsePlanResult("No plan here.")).toThrow("JSON block");
  expect(() => parsePlanResult(planMessage([{ ...sections[0]!, blockedBy: [0] }]))).toThrow(
    "earlier sub-issues",
  );
  expect(() => parsePlanResult(planMessage([{ ...sections[0]!, acceptance: [] }]))).toThrow(
    "Sub-issue 1: acceptance",
  );
  const replies = {
    "Create 3 sub-issues": "create",
    " create 3  sub-issues. ": "create",
    Create: "create",
    Discard: "discard",
    Edit: "edit-ask",
    "edit.": "edit-ask",
    "Split the second one": "edit",
    "Create a fourth sub-issue for migration": "edit",
    "Create smaller sub-issues instead": "edit",
    "Create 2 sub-issues": "edit",
    "Discard the third one": "edit",
    "Edit the first title": "edit",
  };
  for (const [reply, decision] of Object.entries(replies))
    expect([reply, planDecision(reply, 3)]).toEqual([reply, decision]);
});

async function setupPlan() {
  const home = tempHome();
  const root = join(home, "paws");
  const source = join(home, "source");
  mkdirSync(root);
  await git(["init", "-b", "main", source]);
  writeFileSync(join(source, "app.txt"), "Application source");
  await git(["-C", source, "add", "."]);
  await git([
    "-C",
    source,
    "-c",
    "user.name=Paws Test",
    "-c",
    "user.email=paws@example.com",
    "commit",
    "-m",
    "Seed",
  ]);
  const { db, close } = await tempStore();
  const repository = { owner: "acme", repo: "app", remoteUrl: source };
  const purposes: string[] = [];
  const prompts: string[] = [];
  const launch: AgentLaunch = (input) => {
    purposes.push(input.purpose);
    prompts.push(input.prompt);
    const script = join(home, `${purposes.length}.script.json`);
    const trace = join(home, `${purposes.length}.trace.json`);
    writeFileSync(
      script,
      JSON.stringify({
        steps: [
          ...(input.purpose === "plan"
            ? [
                { type: "fs_read", path: "repository/app.txt" },
                { type: "fs_write", path: "repository/app.txt", content: "Changed by a plan" },
              ]
            : []),
          {
            type: "update",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: {
                type: "text",
                text: planMessage(sections),
              },
            },
          },
          { type: "end" },
        ],
      }),
    );
    return {
      command: process.execPath,
      args: [resolve(import.meta.dir, "../src/acp/testing/fake-agent.ts"), trace, script],
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home },
    };
  };
  const jobs = new JobLoop(db, systemClock);
  const outbox = new OutboxDispatcher(db, systemClock);
  const orchestrator = attachTestWork({
    store: db,
    admission: workspaceAdmission(db),
    jobs,
    outbox,
    home,
    pawsRoot: root,
    secretsDir: join(root, "secrets"),
    issues: [
      testIssue("ENG-1", {
        title: "Plan the plan outcome",
        description: "Split this into sub-issues.",
        mode: "plan",
      }),
    ],
    repositories: [repository],
    repositoryAccess: async (_selected, _signal, access) => {
      expect(access).toBe("read");
      return true;
    },
    launch,
  });
  return {
    db,
    close,
    home,
    source,
    purposes,
    prompts,
    jobs,
    outbox,
    orchestrator,
    responses: async () => (await postedTexts(db, "response")).map(({ body }) => body),
  };
}

test("a plan run reads the repository, changes nothing and finishes with its steps as the answer", async () => {
  const { db, close, home, source, purposes, prompts, jobs, outbox, orchestrator, responses } =
    await setupPlan();
  try {
    const { id: itemId, sessionId } = await orchestrator.startIssue();
    await jobs.tick();
    expect(await getTaskMode(db, itemId)).toBe("plan");
    expect(purposes).toEqual(["plan"]);
    expect(prompts.at(-1)).toContain("read-only");
    expect(prompts.at(-1)).toContain(".agents/closeout.yaml");
    const trace = JSON.parse(readFileSync(join(home, `${purposes.length}.trace.json`), "utf8"));
    expect(trace.fs[0]).toMatchObject({ op: "read", ok: true });
    expect(trace.fs[1]).toMatchObject({ op: "write", ok: false });
    expect(readFileSync(join(source, "app.txt"), "utf8")).toBe("Application source");

    expect((await getWorkItem(db, itemId))?.state).toBe("completed");
    expect(await findOpenQuestion(db, sessionId!)).toBeNull();
    const [body, ...others] = await responses();
    expect(others).toEqual([]);
    expect(body).toStartWith("Proposed plan for ENG-1:\n\nThree steps, each one pull request.");
    expect(body).toContain("**2. File approved sub-issues**\nBlocked by 1.");
    expect(body).toContain("- [ ] Screenshot of the filed sub-issues");
    expect(await listWorkItems(db)).toHaveLength(1);
  } finally {
    await orchestrator.shutdown();
    await outbox.idle();
    await close();
  }
}, 30_000);

/* Why: A plan run no longer asks for approval itself, so the test stores the proposal that its question would show. */
async function propose(db: Db, itemId: string, steps: typeof sections) {
  const { run } = await beginImplementRun(db, itemId, Date.now());
  const item = (await getWorkItem(db, itemId))!;
  const plan = parsePlanResult(planMessage(steps));
  await db.transaction((q) =>
    proposePlanSteps(q, item, run.id, item.sessionId!, null, null, plan, Date.now),
  );
  return (await findOpenQuestion(db, item.sessionId!))!;
}

test("a proposed plan accepts an edit and answers with the steps when nobody is a member", async () => {
  const { db, close, outbox, orchestrator, responses } = await setupPlan();
  try {
    const { id: itemId, sessionId } = await orchestrator.startIssue();
    const first = await propose(db, itemId, sections);
    expect((await getWorkItem(db, itemId))?.state).toBe("awaiting_input");
    expect(first).toMatchObject({
      kind: "plan-approval",
      options: ["Create 3 steps in Paws", "Edit", "Discard"],
    });
    expect(first.body).toContain("**2. File approved sub-issues**");
    expect(first.body).toContain("Blocked by 1.");
    expect(first.body).toContain("- [ ] Screenshot of the filed sub-issues");
    expect((await getPlanProposal(db, first.id))?.drafts).toEqual(drafts);
    expect(await responses()).toEqual([]);

    expect(await orchestrator.answerQuestion("Edit")).toBe("answered");
    const edit = (await findOpenQuestion(db, sessionId!))!;
    expect(edit.kind).toBe("plan-approval");
    expect(edit.body).toContain("What should change");
    expect((await getPlanProposal(db, edit.id))?.drafts).toEqual(drafts);
    expect((await getWorkItem(db, itemId))?.state).toBe("awaiting_input");
    const change = "Create smaller sub-issues: drop the smoke-run one.";
    expect(await orchestrator.answerQuestion(change)).toBe("answered");
    expect((await getWorkItem(db, itemId))?.state).toBe("queued");
    const resumes = (await listJobs(db)).filter((job) => job.queue === JOB_KIND.resume);
    expect(resumes.map((job) => job.payload)).toEqual([
      expect.objectContaining({
        itemId,
        handoff: expect.stringContaining(`Requested change: ${change}`),
      }),
    ]);

    const second = await propose(db, itemId, sections.slice(0, 2));
    expect(second.options).toEqual(["Create 2 steps in Paws", "Edit", "Discard"]);
    await seed(db, (q) =>
      q.orm
        .update(q.t.workspaceMember)
        .set({ active: 0 })
        .where(eq(q.t.workspaceMember.userId, TEST_STARTER)),
    );
    expect(
      await orchestrator.answerQuestion(
        "create 2 STEPS IN PAWS\n\n🐕 Written by Kyoto, an AI agent, on Pascal's behalf —",
      ),
    ).toBe("answered");
    expect((await getWorkItem(db, itemId))?.state).toBe("completed");
    expect((await getQuestion(db, second.id))?.answer).toBe("Create 2 steps in Paws");
    const [body, ...others] = await responses();
    expect(others).toEqual([]);
    expect(body).toContain("No workspace member");
    for (const draft of drafts.slice(0, 2)) expect(body).toContain(draft.title);
    expect(
      await orchestrator.answerFromPaws({
        questionId: second.id,
        answer: "Create 2 steps in Paws",
        answeredBy: TEST_STARTER,
        answeredByName: "Ada",
      }),
    ).toBe("rejected");
    expect(await responses()).toHaveLength(1);
    expect(await listWorkItems(db)).toHaveLength(1);
  } finally {
    await orchestrator.shutdown();
    await outbox.idle();
    await close();
  }
}, 30_000);

test("Discard completes a proposed plan with one response and files nothing", async () => {
  const { db, close, outbox, orchestrator, responses } = await setupPlan();
  try {
    const { id: itemId } = await orchestrator.startIssue();
    expect((await propose(db, itemId, sections)).kind).toBe("plan-approval");
    expect(await orchestrator.answerQuestion("Discard")).toBe("answered");
    expect((await getWorkItem(db, itemId))?.state).toBe("completed");
    expect(await responses()).toEqual(["Discarded the proposal. Nothing was filed."]);
    expect(await listWorkItems(db)).toHaveLength(1);
  } finally {
    await orchestrator.shutdown();
    await outbox.idle();
    await close();
  }
}, 30_000);

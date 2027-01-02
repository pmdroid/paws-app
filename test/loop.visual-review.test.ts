import { execFile, execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { expect, test } from "bun:test";
import { JOB_KIND, type Clock } from "../src/core";
import {
  JobLoop,
  applyWorkItemEvent,
  enqueueJobOnce,
  getCheckRecordSteps,
  getLinkAsk,
  OutboxDispatcher,
  getRun,
  getWorkItem,
  listEvidence,
  listJobs,
  listVisualReviewMarks,
  listVisualReviews,
  listWorkItems,
  runnerHasCapacity,
  saveCheckpoint,
  submitCommand,
  type Db,
  type VisualReviewMark,
} from "../src/db";
import {
  createFakeCloseoutGate,
  type CloseoutVerdict,
  type FakeCloseoutGate,
} from "../src/closeout";
import { createEvidenceStore } from "../src/evidence";
import agentPictures from "../packages/plugin-agent-pictures/src/index";
import {
  createFakeGitHub,
  createFakePullRequestArtifactAttachments,
} from "../packages/plugin-github/src/github";
import { VISUAL_REVIEW_NEEDS_LINK, type AgentLaunch } from "../src/loop";
import { restartSteps } from "../src/loop/operations";
import { addTestMember } from "./saved-work-item";
import { saveSchedulingContext } from "./scheduling-context";
import {
  askedQuestions,
  attachTestWork,
  postedTexts,
  testIssue,
  TEST_STARTER,
  TEST_WORKSPACE,
} from "./start-work";
import {
  findOpenQuestion,
  getQuestion,
  getVisualReview,
  pawsAnswererId,
  rejectedEvidenceIdsSteps,
  visualReviewContinueQuestion,
  VISUAL_REVIEW_ROUNDS,
} from "../src/questions";
import { copySeededRepo, githubClient, unownedGitExec } from "./e2e-harness";
import { screenshotPng } from "./png";
import { stage } from "./stage-fixture";
import type { StagePlugin, StageNeed } from "../src/plugins";
import { workspaceAdmission } from "./fake-workspace";
import { tempStore } from "./pglite";
import { seedRunnerLease } from "./runner-lease-seed";
import { forGitHub } from "./github-repository";

const exec = promisify(execFile);
const fakeAgent = new URL("../src/acp/testing/fake-agent.ts", import.meta.url).pathname;
const DAY_MS = 24 * 60 * 60_000;
const STARTER = pawsAnswererId(TEST_STARTER);
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

const POLICY = `specVersion: "0.1"
items:
  - id: visual-proof
    kind: evidence
    gate: beforePR
    media: [image]
    minimum: 2
  - id: look
    kind: agent-pictures
    gate: beforePR
    after: [visual-proof]
    config:
      evidence: visual-proof
`;

type Step = Record<string, unknown>;

const IDENTITY = [
  "-c",
  "user.name=Paws Test",
  "-c",
  "user.email=paws-test@example.com",
  "-c",
  "commit.gpgsign=false",
];

/* Why: Pictures count only at the commit they show, so the agent commits before it publishes. */
function commitAll(worktree: string, message: string): void {
  execFileSync("git", ["-C", worktree, "add", "."]);
  execFileSync("git", [...IDENTITY, "-C", worktree, "commit", "-qm", message]);
}

function publishTwo(worktree: string, n: number): Step[] {
  const names = [`shot-${2 * n - 1}.png`, `shot-${2 * n}.png`];
  for (const name of names)
    writeFileSync(path.join(worktree, name), Buffer.concat([PNG, Buffer.from(name)]));
  commitAll(worktree, `Settings screen ${n}`);
  return names.map((name) => ({ type: "publish_artifact", path: name, checkId: "visual-proof" }));
}

test("two screenshots published 10 s apart end the turn with one link ask that names both and stays open", async () => {
  const f = await pausedForReview();
  try {
    const item = (await listWorkItems(f.db))[0]!;
    expect(item.state).toBe("awaiting_input");
    expect(item.checkpoint?.phase).toBe("awaiting_input");
    expect((await getRun(f.db, item.currentRunId!))?.status).toBe("ended");
    expect(await runnerHasCapacity(f.db, f.runnerId, Date.now())).toBe(true);
    const [first, second] = await listEvidence(f.db, item.id);
    expect(second!.createdAt - first!.createdAt).toBeGreaterThanOrEqual(10_000);
    expect(f.lastPublication()).toMatch(
      /^\[shot-2\.png\]\(<https:\/\/paws\.example\/evidence\/[^>]+>\)$/,
    );

    const open = (await findOpenQuestion(f.db, f.sessionId))!;
    expect(open.kind).toBe("link");
    expect(await getLinkAsk(f.db, open.id)).toMatchObject({
      kind: "screenshots",
      headCommit: item.checkpoint?.wipCommit,
    });
    expect(await f.questions()).toHaveLength(1);
    expect(open.options).toContain("Request changes");
    expect(open.body).toContain("Does this look right?");
    expect(open.body).toContain(
      `look asks about ${item.checkpoint!.wipCommit!.slice(0, 7)} and shows: shot-1.png, shot-2.png.`,
    );
    expect(open.body).toContain(
      "Decide in Paws: https://paws.example/dashboard/issues/ENG-7#visual-review",
    );

    const posted = await postedTexts(f.db);
    for (const step of [60_000, 60 * 60_000, DAY_MS, DAY_MS * 3]) {
      f.advance(step);
      await f.tickAll();
    }
    expect(await postedTexts(f.db)).toEqual(posted);
    expect(await f.questions()).toHaveLength(1);
    expect((await listWorkItems(f.db))[0]!.state).toBe("awaiting_input");
    expect((await findOpenQuestion(f.db, f.sessionId))?.id).toBe(open.id);
  } finally {
    await f.close();
  }
}, 90_000);

test("a Paws without an https dashboard link leaves the check unapproved and asks for no visual review", async () => {
  const f = await pausedForReview({ publicUrl: "http://127.0.0.1:8787" });
  try {
    await f.until(async () => (await f.notes(VISUAL_REVIEW_NEEDS_LINK)) === 1);
    expect(await listVisualReviews(f.db, (await listWorkItems(f.db))[0]!.id)).toEqual([]);
    for (const { options } of await f.questions())
      for (const option of ["Accept", "Approve"]) expect(options).not.toContain(option);
    expect((await f.questions()).map((question) => question.body.split("\n")[0])).toEqual([
      "Closeout needs your help.",
    ]);
    expect(await f.orchestrator.answerQuestion("Accept")).toBe("answered");
    expect(await listVisualReviews(f.db, (await listWorkItems(f.db))[0]!.id)).toEqual([]);
    expect(f.github.opened).toHaveLength(0);
  } finally {
    await f.close();
  }
}, 90_000);

test("a request for changes from someone else leaves the review open until the person who started the work asks", async () => {
  const f = await pausedForReview();
  try {
    const open = (await findOpenQuestion(f.db, f.sessionId))!;
    expect(await f.requestChanges("Looks good", "someone-else")).toBe("forbidden");
    expect((await getQuestion(f.db, open.id))?.status).toBe("open");
    expect((await getVisualReview(f.db, open.id))?.outcome).toBeNull();
    expect((await listWorkItems(f.db))[0]!.state).toBe("awaiting_input");
    expect((await listJobs(f.db)).filter((job) => job.queue === JOB_KIND.resume)).toHaveLength(0);

    expect(await f.requestChanges("Looks good")).toBe("answered");
    expect(await getQuestion(f.db, open.id)).toMatchObject({
      status: "answered",
      answeredBy: STARTER,
    });
    expect(await getVisualReview(f.db, open.id)).toMatchObject({
      outcome: "changes_requested",
      feedback: "Looks good",
    });
    expect(f.github.opened).toHaveLength(0);
  } finally {
    await f.close();
  }
}, 90_000);

test("the project lead can approve on the page and nobody else can", async () => {
  const f = await pausedForReview();
  try {
    const open = (await findOpenQuestion(f.db, f.sessionId))!;
    expect(await f.approve("someone-else")).toBe("forbidden");
    expect((await getVisualReview(f.db, open.id))?.outcome).toBeNull();
    expect(await f.approve("lead-1")).toBe("answered");
    expect(await getVisualReview(f.db, open.id)).toMatchObject({
      outcome: "accepted",
      answeredBy: pawsAnswererId("lead-1"),
    });
  } finally {
    await f.close();
  }
}, 90_000);

test("a pause holds the review, and Stop closes it without a decision", async () => {
  const f = await pausedForReview();
  try {
    const open = (await findOpenQuestion(f.db, f.sessionId))!;
    const { id: itemId } = (await listWorkItems(f.db))[0]!;
    await applyWorkItemEvent(f.db, itemId, "pause");
    expect((await listWorkItems(f.db))[0]!.state).toBe("paused");
    expect((await getQuestion(f.db, open.id))?.status).toBe("open");

    f.advance(DAY_MS);
    await f.tickAll();
    expect(await f.questions()).toHaveLength(1);
    expect(await f.approve(TEST_STARTER, open.id)).toBe("rejected");
    expect((await getVisualReview(f.db, open.id))?.outcome).toBeNull();

    expect(
      await submitCommand(f.db, f.orchestrator.bus, {
        type: "stop",
        source: "dashboard",
        itemId,
        requestedAt: Date.now(),
      }),
    ).toEqual({ applied: true });
    expect((await getWorkItem(f.db, itemId))?.state).toBe("cancelled");
    expect((await getQuestion(f.db, open.id))?.status).toBe("cancelled");
    expect(await f.approve(TEST_STARTER, open.id)).toBe("rejected");
    expect((await getVisualReview(f.db, open.id))?.outcome).toBeNull();
  } finally {
    await f.close();
  }
}, 90_000);

test("Approve on the page records the approval, passes the check and opens the pull request", async () => {
  const f = await pausedForReview();
  try {
    const open = (await findOpenQuestion(f.db, f.sessionId))!;
    const item = (await listWorkItems(f.db))[0]!;
    const wip = item.checkpoint?.wipCommit;
    expect(wip).toMatch(/^[0-9a-f]{40}$/);
    expect(await f.approve()).toBe("answered");
    expect(await getVisualReview(f.db, open.id)).toMatchObject({
      outcome: "accepted",
      answeredBy: STARTER,
      headCommit: wip,
      evidenceIds: (await listEvidence(f.db, item.id)).map((row) => row.id),
    });
    expect((await getVisualReview(f.db, open.id))?.answeredAt).toBeNumber();

    await f.driveUntil(() => f.github.opened.length > 0);
    expect(f.github.opened).toHaveLength(1);
    const body = f.github.opened[0]!.body;
    expect(body).toContain(
      `look: "Does this look right?" Approved by Ada in Paws for ${wip!.slice(0, 7)}.`,
    );
    for (const shot of await listEvidence(f.db, item.id))
      expect(body).toContain(`[${shot.displayName}](<https://paws.example/evidence/${shot.id}>)`);
    await f.driveUntil(async () => (await f.pullBody()).includes("/user-attachments/assets/2)"));
    expect(f.attachments.uploads).toHaveLength(2);
    expect(await f.pullBody()).toContain(
      "![shot-1.png](https://github.com/user-attachments/assets/1)\n\n![shot-2.png](https://github.com/user-attachments/assets/2)\n\n<!-- /paws:evidence -->",
    );
    expect(f.prompts).toHaveLength(1);
    expect(await f.questions()).toHaveLength(1);
    expect((await getWorkItem(f.db, item.id))?.state).not.toBe("awaiting_input");
  } finally {
    await f.close();
  }
}, 120_000);

test("a note on the page requests changes, and new screenshots ask again", async () => {
  const f = await pausedForReview();
  try {
    const first = (await findOpenQuestion(f.db, f.sessionId))!;
    const item = (await listWorkItems(f.db))[0]!;

    expect(await f.requestChanges("Make the hint under Model shorter")).toBe("answered");
    expect(await getVisualReview(f.db, first.id)).toMatchObject({
      outcome: "changes_requested",
      feedback: "Make the hint under Model shorter",
    });
    const before = (await listEvidence(f.db, item.id)).map((row) => row.id);
    const rejectedBefore = await f.db.run((q) => rejectedEvidenceIdsSteps(q, item.id));
    expect([...rejectedBefore].sort()).toEqual(before.sort());

    await f.driveUntil(async () => (await f.questions()).length === 2);
    expect(f.prompts[1]).toContain("Make the hint under Model shorter");
    expect(f.prompts[1]).toContain('checkId "visual-proof"');
    const second = (await f.questions())[1]!;
    expect(second.body).toContain("shot-3.png");
    expect(second.body).toContain("shot-4.png");
    expect(second.body).not.toContain("shot-1.png");
    expect((await getWorkItem(f.db, item.id))?.state).toBe("awaiting_input");
    const rejected = await f.db.run((q) => rejectedEvidenceIdsSteps(q, item.id));
    expect(
      (await listEvidence(f.db, item.id))
        .filter((row) => !rejected.has(row.id))
        .map((row) => row.displayName),
    ).toEqual(["shot-3.png", "shot-4.png"]);
  } finally {
    await f.close();
  }
}, 120_000);

test("Request changes from the run page hands the marked screenshot and note to the agent", async () => {
  let worktree = "";
  const f = await pausedForReview({
    implement(dir, n, prompt) {
      worktree = dir;
      return n === 1 || prompt.includes('publish_artifact and checkId "visual-proof"')
        ? publishTwo(dir, n)
        : [];
    },
  });
  try {
    const open = (await findOpenQuestion(f.db, f.sessionId))!;
    const item = (await listWorkItems(f.db))[0]!;
    const shot = (await listEvidence(f.db, item.id))[1]!;
    const marked = Buffer.concat([PNG, Buffer.from("red circle")]);
    const mark = {
      id: "01JAAAAAAAAAAAAAAAAAAAAAAA",
      questionId: open.id,
      evidenceId: shot.id,
      sizeBytes: marked.byteLength,
      sha256: createHash("sha256").update(marked).digest("hex"),
      createdAt: Date.now(),
    };
    writeFileSync(path.join(f.evidenceRoot, mark.id), marked);
    const note = "Move the save button left";

    expect(await f.requestChanges(note, "someone-else", [mark])).toBe("forbidden");
    expect((await getQuestion(f.db, open.id))?.status).toBe("open");
    expect(await listVisualReviewMarks(f.db, open.id)).toEqual([]);

    expect(await f.requestChanges(note, TEST_STARTER, [mark], open.id)).toBe("answered");
    expect(await getVisualReview(f.db, open.id)).toMatchObject({
      outcome: "changes_requested",
      answeredBy: STARTER,
      feedback: "Move the save button left",
    });
    expect(await listVisualReviewMarks(f.db, open.id)).toEqual([mark]);
    expect(await f.requestChanges(note, TEST_STARTER, [mark], open.id)).toBe("rejected");

    await f.driveUntil(async () => (await f.questions()).length === 2);
    expect(f.prompts[1]).toContain("Move the save button left");
    expect(f.prompts[1]).toContain(
      `- ./.paws-visual-review/${mark.id}.png: shot-2.png (evidence ${shot.id}, published at commit ${shot.headCommit.slice(0, 7)})`,
    );
    const text = f
      .received(1)
      .map((block) => block.text ?? "")
      .join("\n");
    const local = new RegExp(`\\./\\.paws-visual-review/[0-9a-f]{64}/${mark.id}\\.png`).exec(
      text,
    )?.[0];
    expect(local).toBeString();
    expect(text).toContain(`Input file: ${local} (image/png)`);
    expect(readFileSync(path.join(worktree, local!))).toEqual(marked);
    const ignored = await exec("git", ["-C", worktree, "check-ignore", local!]);
    expect(ignored.stdout.trim()).toBe(local!);
    expect(readFileSync(path.join(f.evidenceRoot, shot.id))).toEqual(
      Buffer.concat([PNG, Buffer.from("shot-2.png")]),
    );
  } finally {
    await f.close();
  }
}, 120_000);

test("after three rounds of changes Paws asks whether to keep going instead of resuming", async () => {
  const f = await pausedForReview();
  try {
    for (let round = 1; round <= VISUAL_REVIEW_ROUNDS; round++) {
      expect(await f.requestChanges(`Change ${round}`)).toBe("answered");
      if (round < VISUAL_REVIEW_ROUNDS)
        await f.driveUntil(async () => (await f.questions()).length === round + 1);
    }
    await f.tickAll();
    expect(f.prompts).toHaveLength(VISUAL_REVIEW_ROUNDS);
    expect(await f.questions()).toHaveLength(VISUAL_REVIEW_ROUNDS + 1);
    const asked = (await f.questions()).at(-1)!;
    expect(asked.body).toContain(visualReviewContinueQuestion(VISUAL_REVIEW_ROUNDS));
    expect(asked.options).toEqual(["Keep going"]);
    expect((await listWorkItems(f.db))[0]!.state).toBe("awaiting_input");
    expect(
      (await listJobs(f.db)).filter(
        (job) => job.queue === JOB_KIND.resume && job.finishedAt === null,
      ),
    ).toEqual([]);

    expect(await f.orchestrator.answerQuestion("Keep going")).toBe("answered");
    await f.driveUntil(async () => (await f.questions()).length === VISUAL_REVIEW_ROUNDS + 2);
    expect(f.prompts).toHaveLength(VISUAL_REVIEW_ROUNDS + 1);
    expect(f.prompts.at(-1)).toContain(`Change ${VISUAL_REVIEW_ROUNDS}`);
    expect((await f.questions()).at(-1)!.body).toContain("Decide in Paws:");
  } finally {
    await f.close();
  }
}, 180_000);

test("a new commit after the approval asks again, also about the same pictures", async () => {
  const pictures = (worktree: string, n: number) => {
    writeFileSync(path.join(worktree, "settings.html"), `<p>version ${n}</p>\n`);
    return publishTwo(worktree, 1);
  };
  const f = await pausedForReview({
    implement: (worktree, n) => (n <= 2 ? pictures(worktree, n) : []),
  });
  try {
    const first = (await findOpenQuestion(f.db, f.sessionId))!;
    expect(await f.approve()).toBe("answered");
    await f.anotherTurn("Also tighten the copy");
    await f.driveUntil(async () => (await f.questions()).length === 2);

    expect(f.github.opened).toHaveLength(0);
    expect(f.prompts).toHaveLength(2);
    const before = await getVisualReview(f.db, first.id);
    const second = (await findOpenQuestion(f.db, f.sessionId))!;
    const after = await getVisualReview(f.db, second.id);
    expect(after!.headCommit).not.toBe(before!.headCommit);
    expect(after!.approval!.show.map(({ title }) => title)).toEqual(["shot-1.png", "shot-2.png"]);
    expect(after!.evidenceIds).not.toContain(before!.evidenceIds[0]);
    expect((await listWorkItems(f.db))[0]!.state).toBe("awaiting_input");

    expect(await f.approve()).toBe("answered");
    await f.driveUntil(() => f.github.opened.length > 0);
    expect(f.github.opened).toHaveLength(1);
  } finally {
    await f.close();
  }
}, 180_000);

test("an accepted review at an unchanged head stays accepted when the checkpoint names another commit", async () => {
  const f = await pausedForReview();
  try {
    const open = (await findOpenQuestion(f.db, f.sessionId))!;
    const item = (await listWorkItems(f.db))[0]!;
    const head = item.checkpoint!.wipCommit!;
    const base = item.checkpoint!.baseSha!;
    expect(head).not.toBe(base);
    await saveCheckpoint(f.db, item.id, {
      phase: "awaiting_input",
      baseSha: base,
      wipCommit: base,
    });

    expect(await f.approve()).toBe("answered");
    expect((await getVisualReview(f.db, open.id))?.headCommit).toBe(head);

    await f.driveUntil(async () => f.github.opened.length > 0 || (await f.questions()).length > 1);
    expect((await getVisualReview(f.db, open.id))?.outcome).toBe("accepted");
    expect(await f.questions()).toHaveLength(1);
    expect(f.github.opened).toHaveLength(1);
  } finally {
    await f.close();
  }
}, 120_000);

const SCREENS = [
  "Runner card with three sessions desktop.png",
  "Runner card with three sessions 390.png",
  "Idle runner card desktop.png",
  "Idle runner card 390.png",
];

function publishScreensThreeTimes(worktree: string): Step[] {
  const steps = [1, 2, 3].flatMap((copy) =>
    SCREENS.map((displayName, index) => {
      const file = `screen-${index}-${copy}.png`;
      writeFileSync(path.join(worktree, file), Buffer.concat([PNG, Buffer.from(file)]));
      return { type: "publish_artifact", path: file, displayName, checkId: "visual-proof" };
    }),
  );
  commitAll(worktree, "Runner cards");
  return steps;
}

test("4 screens published 3 times ask once about the 4 latest files, and Approve passes the check", async () => {
  const f = await pausedForReview({
    implement: (worktree, n) => (n === 1 ? publishScreensThreeTimes(worktree) : []),
  });
  try {
    const item = (await listWorkItems(f.db))[0]!;
    const rows = await listEvidence(f.db, item.id);
    expect(rows).toHaveLength(12);
    const latest = rows.slice(8).map((row) => row.id);
    const open = (await findOpenQuestion(f.db, f.sessionId))!;
    expect((await getVisualReview(f.db, open.id))?.evidenceIds).toEqual(latest);
    const [question] = await f.questions();
    expect(question!.body).toContain(`and shows: ${SCREENS.join(", ")}.`);

    expect(await f.approve()).toBe("answered");
    await f.driveUntil(async () => f.github.opened.length > 0 || (await f.questions()).length > 1);
    expect(await f.questions()).toHaveLength(1);
    expect(f.github.opened).toHaveLength(1);
    expect(f.github.opened[0]!.body.match(/\(<https:\/\/paws\.example\/evidence\//g)).toHaveLength(
      4,
    );
  } finally {
    await f.close();
  }
}, 120_000);

async function asksPerson(db: Db, head: string, reviewerFault?: string): Promise<CloseoutVerdict> {
  const files = await listEvidence(db, (await listWorkItems(db))[0]!.id);
  const show = files.map(({ id, sha256, displayName }) => ({
    kind: "image" as const,
    title: displayName,
    file: { id, sha256 },
  }));
  const question = "Does this look right?";
  const items = [
    {
      ...{ id: "independent-review", kind: "review", message: reviewerFault ?? "" },
      state: reviewerFault ? ("failed" as const) : ("passed" as const),
    },
    { id: "visual-proof", kind: "evidence", state: "passed" as const, message: "" },
    {
      ...{ id: "look", kind: "verify", state: "missing" as const, message: question },
      stage: {
        stageId: "agent-pictures",
        displayName: "Agent pictures",
        findings: [],
        evidence: show.map(({ file }) => file),
        approval: { question, show, draw: true as const, digest: "d".repeat(64) },
        visualReview: true as const,
      },
    },
  ];
  const summary = "Closeout: blocked\nlook: missing";
  return {
    decision: "blocked",
    exhausted: false,
    summary,
    result: {
      outcome: "blocked",
      taskId: "ENG-7",
      base: "",
      head,
      fixAttempts: 0,
      evaluations: 1,
      exitCode: 3,
      summary,
      ...(reviewerFault ? { reviewerFault } : {}),
      decision: {
        specVersion: "0.1",
        decision: "blocked",
        gate: "beforePR",
        base: "",
        head,
        candidate: { session: "s", model: "m", provider: "p" },
        policy: { path: null, digest: null, absent: false },
        items,
        warnings: [],
      },
    },
  };
}

const ACCEPTED: CloseoutVerdict = { decision: "accepted", exhausted: false, summary: "accepted" };

function heldGate() {
  const gate = createFakeCloseoutGate();
  let release!: () => void;
  gate.held = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { gate, release: () => release() };
}

test("a failing reviewer is asked again after an approval, and the approval stays", async () => {
  const { gate, release } = heldGate();
  const f = await pausedForReview({ gate });
  try {
    await f.until(() => gate.runs.length === 1);
    const { headSha } = gate.runs[0]!;
    gate.next = await asksPerson(f.db, headSha);
    release();
    await f.turn;
    await f.tickAll();
    const open = (await findOpenQuestion(f.db, f.sessionId))!;
    expect(open.body).toContain("Does this look right?");

    gate.next = await asksPerson(f.db, headSha, "No usable review");
    expect(await f.approve()).toBe("answered");
    await f.driveUntil(() => gate.decisions.length === 1);
    await f.tickAll();
    expect(gate.runs).toHaveLength(1);
    gate.next = ACCEPTED;
    f.advance(60_000);
    expect(await f.recheck()).not.toBeNull();
    expect(gate.runs).toHaveLength(2);
    expect((await getVisualReview(f.db, open.id))?.outcome).toBe("accepted");
    expect(await findOpenQuestion(f.db, f.sessionId)).toBeNull();
  } finally {
    release();
    await f.close();
  }
}, 90_000);

test("a reviewer that keeps failing leaves the other results of the commit in its record", async () => {
  const { gate, release } = heldGate();
  const f = await pausedForReview({ gate });
  try {
    await f.until(() => gate.runs.length === 1);
    const { headSha } = gate.runs[0]!;
    const verdict = await asksPerson(f.db, headSha, "No usable review");
    const finding = { ruleId: "no-x", path: "src/a.ts", line: 3, column: 1, remediation: "Use y" };
    const { decision } = verdict.result!;
    const item = { id: "rulecheck", kind: "rulecheck", state: "passed" as const, message: "found" };
    gate.next = {
      ...verdict,
      result: {
        ...verdict.result!,
        decision: { ...decision!, items: [...decision!.items, item] },
        rulecheck: {
          ...{ mode: "shadow", outcome: "findings", findings: [finding] },
          ...{ version: null, stderrTail: "" },
        },
      },
    };
    release();
    await f.turn;
    await f.tickAll();
    for (let retry = 0; retry < 3; retry++) {
      f.advance(15 * 60_000);
      await f.recheck();
      await f.tickAll();
    }
    expect((await findOpenQuestion(f.db, f.sessionId))?.body).toContain("Name another reviewer");
    const { id } = (await listWorkItems(f.db))[0]!;
    const record = await f.db.run((q) => getCheckRecordSteps(q, id, headSha));
    expect(record).toMatchObject({
      ...{ result: "blocked", message: expect.stringContaining("No usable review") },
      checks: expect.arrayContaining([
        expect.objectContaining({ id: "independent-review", result: "failed" }),
        expect.objectContaining({ id: "rulecheck", findings: [finding] }),
      ]),
    });
  } finally {
    release();
    await f.close();
  }
}, 90_000);

async function rebaseOntoNewMain(f: { bare: string; root: string }, worktree: string) {
  const other = path.join(f.root, `main-${Date.now()}`);
  await exec("git", ["clone", f.bare, other]);
  await writeFile(path.join(other, "CHANGELOG.md"), "main moved\n");
  await exec("git", ["-C", other, "add", "."]);
  await exec("git", [...IDENTITY, "-C", other, "commit", "-m", "main moved"]);
  await exec("git", ["-C", other, "push", "origin", "HEAD:main"]);
  await exec("git", ["-C", worktree, "fetch", "origin", "main", "+main:refs/paws/upstream-main"]);
  await exec("git", [...IDENTITY, "-C", worktree, "rebase", "origin/main"]);
}

async function headOf(worktree: string): Promise<string> {
  return (await exec("git", ["-C", worktree, "rev-parse", "HEAD"])).stdout.trim();
}

async function reverifyNow(db: Db, itemId: string, key: string): Promise<void> {
  await applyWorkItemEvent(db, itemId, "answer_received");
  await applyWorkItemEvent(db, itemId, "turn_ended");
  await enqueueJobOnce(db, {
    queue: JOB_KIND.reverify,
    jobKey: key,
    payload: { itemId },
    now: Date.now(),
  });
}

test("a rebase while the request is open closes it, and needs new pictures and a new answer", async () => {
  let worktree = "";
  const f = await pausedForReview({
    implement(dir, n) {
      worktree = dir;
      return n <= 2 ? publishTwo(dir, n) : [];
    },
  });
  try {
    const first = (await findOpenQuestion(f.db, f.sessionId))!;
    const item = (await listWorkItems(f.db))[0]!;
    const reviewed = (await getVisualReview(f.db, first.id))!.headCommit!;
    await rebaseOntoNewMain(f, worktree);
    expect(await headOf(worktree)).not.toBe(reviewed);
    await reverifyNow(f.db, item.id, "rebased");
    await f.driveUntil(async () => (await getWorkItem(f.db, item.id))?.state === "queued");
    await f.orchestrator.reconcileExecution();
    await f.driveUntil(async () => (await f.questions()).length === 2);

    expect((await getQuestion(f.db, first.id))?.status).toBe("cancelled");
    expect(f.prompts).toHaveLength(2);
    const second = (await findOpenQuestion(f.db, f.sessionId))!;
    expect(second.body).toContain("shows: shot-3.png, shot-4.png.");
    expect((await getVisualReview(f.db, second.id))?.headCommit).toBe(await headOf(worktree));
    expect((await getWorkItem(f.db, item.id))?.state).toBe("awaiting_input");
    expect(f.github.opened).toHaveLength(0);
  } finally {
    await f.close();
  }
}, 120_000);

async function pausedForReview(
  options: {
    implement?: (worktree: string, n: number, prompt: string) => Step[];
    gate?: FakeCloseoutGate;
    publicUrl?: string;
    stage?: StagePlugin<StageNeed>;
  } = {},
) {
  const layout = await repoLayout(
    options.stage
      ? 'specVersion: "0.1"\nitems:\n  - id: visual-proof\n    kind: verify-widgets\n    gate: beforePR\n    config: {}\n'
      : POLICY,
  );
  let offset = 0;
  const clock: Clock = { now: () => Date.now() + offset, mono: () => performance.now() + offset };
  const { db, close: closeDb } = await tempStore();
  const jobs = new JobLoop(db, clock);
  const outbox = new OutboxDispatcher(db, clock);
  const evidenceRoot = path.join(layout.pawsRoot, "evidence");
  let spacing = 0;
  const store = createEvidenceStore({
    store: db,
    root: evidenceRoot,
    now: () => clock.now() + spacing,
  });
  const github = createFakeGitHub();
  const attachments = createFakePullRequestArtifactAttachments();
  const client = githubClient(layout.bare, github);
  const results: string[] = [];
  const prompts: string[] = [];
  const implementResults: string[] = [];
  let implementResult = "";
  const implement =
    options.implement ??
    ((worktree: string, n: number, prompt: string) =>
      n === 1 || prompt.includes('publish_artifact and checkId "visual-proof"')
        ? publishTwo(worktree, n)
        : []);
  const launch: AgentLaunch = (input) => {
    const n = results.length + 1;
    const scriptPath = path.join(layout.root, `script-${n}.json`);
    const resultPath = path.join(layout.root, `result-${n}.json`);
    results.push(resultPath);
    let steps: Step[] = [];
    if (input.purpose === "implement" || input.purpose === "fix") {
      prompts.push(input.prompt);
      implementResults.push(resultPath);
      if (prompts.length === 1) implementResult = resultPath;
      steps = implement(input.worktree, prompts.length, input.prompt);
    }
    steps.push({ type: "end", stopReason: "end_turn" });
    writeFileSync(scriptPath, JSON.stringify({ model: "test-claude-model", steps }));
    return {
      command: process.execPath,
      args: [fakeAgent, resultPath, scriptPath],
      env: process.env,
    };
  };
  const orchestrator = attachTestWork({
    issues: [testIssue("ENG-7", { title: "Settings screen" })],
    store: db,
    admission: workspaceAdmission(db),
    jobs,
    outbox,
    clock,
    pawsRoot: layout.pawsRoot,
    home: layout.home,
    workFiles: { root: path.join(layout.pawsRoot, "work-files"), secrets: async () => false },
    evidence: {
      store: {
        async save(input) {
          const saved = await store.save(input);
          spacing += 10_000;
          return saved;
        },
      },
      publicUrl: options.publicUrl ?? "https://paws.example",
      root: evidenceRoot,
    },
    repositories: [{ owner: "pmdroid", repo: "paws-demo", remoteUrl: layout.bare }],
    publicationGitExec: unownedGitExec,
    githubForRepository: forGitHub(() => ({
      appId: "1",
      installationId: "2",
      privateKeyPem: privateKey as string,
      client: {
        request: async (request) =>
          request.path === "/repos/pmdroid/paws-demo"
            ? { status: 200, body: { id: 42 } }
            : (attachments.respond(request) ?? client.request(request)),
      },
    })),
    launch,
    ...(options.gate ? { closeoutGate: () => options.gate! } : {}),
    verifyStages: [
      options.stage
        ? { plugin: options.stage }
        : { plugin: agentPictures(), displayName: "Agent pictures" },
    ],
  });
  const { id: itemId, sessionId } = await orchestrator.startIssue();
  await saveSchedulingContext(db, {
    itemId,
    projectId: "project-1",
    projectLeadId: pawsAnswererId("lead-1"),
  });
  for (const member of ["lead-1", "someone-else"]) await addTestMember(db, member);
  const running = jobs.tick();
  const runnerId = leaseActiveRun(db);
  if (!options.gate?.held) {
    await running;
    await outboxIdle(outbox);
    expect((await listEvidence(db, itemId)).length).toBeGreaterThanOrEqual(2);
  }
  const waiting = async (chosen?: string) => {
    const questionId = chosen ?? (await findOpenQuestion(db, sessionId!))?.id;
    if (questionId === undefined) throw new Error("No visual review is waiting");
    return questionId;
  };
  const person = (id: string) => ({
    answeredBy: pawsAnswererId(id),
    actor: { workspaceId: TEST_WORKSPACE, userId: id, name: id === TEST_STARTER ? "Ada" : id },
    ...(id === TEST_STARTER ? { workspaceAdmin: true } : {}),
  });
  return {
    db,
    sessionId: sessionId!,
    turn: running,
    recheck: () => jobs.tick([JOB_KIND.reverify]),
    bare: layout.bare,
    root: layout.root,
    async until(done: () => boolean | Promise<boolean>) {
      const deadline = Date.now() + 30_000;
      while (!(await done())) {
        if (Date.now() > deadline) throw new Error("timed out");
        await outboxIdle(outbox);
        await Bun.sleep(20);
      }
    },
    github,
    attachments,
    async pullBody() {
      const answer = await client.request({
        method: "GET",
        path: "/repos/pmdroid/paws-demo/pulls/1",
        token: "",
      });
      return (answer.body as { body: string }).body;
    },
    prompts,
    orchestrator,
    evidenceRoot,
    received(n: number) {
      const result = JSON.parse(readFileSync(implementResults[n]!, "utf8")) as {
        prompts?: { type: string; text?: string }[][];
      };
      return (result.prompts ?? []).flat();
    },
    runnerId: await runnerId,
    advance(ms: number) {
      offset += ms;
    },
    async tickAll() {
      while ((await jobs.tick()) !== null);
      await outboxIdle(outbox);
    },
    async driveUntil(done: () => boolean | Promise<boolean>) {
      const deadline = Date.now() + 90_000;
      while (!(await done())) {
        if (Date.now() > deadline) throw new Error(JSON.stringify(await listJobs(db)));
        const state = (await listWorkItems(db))[0]!.state;
        if (state === "failed")
          throw new Error(`task ${state}: ${JSON.stringify((await listWorkItems(db))[0])}`);
        const job = await jobs.tick();
        await outboxIdle(outbox);
        if (job === null) await Bun.sleep(20);
      }
    },
    async questions() {
      return (await askedQuestions(db)).map((question) => ({
        body: question.body,
        options: (question.options ?? []) as readonly unknown[],
      }));
    },
    async approve(by = TEST_STARTER, chosen?: string) {
      return orchestrator.decideLinkAsk({
        questionId: await waiting(chosen),
        decision: "approve",
        note: null,
        ...person(by),
      });
    },
    async requestChanges(
      note: string,
      by = TEST_STARTER,
      marks?: readonly VisualReviewMark[],
      chosen?: string,
    ) {
      return orchestrator.decideLinkAsk({
        questionId: await waiting(chosen),
        decision: "changes",
        note,
        ...(marks ? { marks } : {}),
        ...person(by),
      });
    },
    async anotherTurn(body: string) {
      const item = (await getWorkItem(db, itemId))!;
      await db.transaction((q) =>
        restartSteps(q, item, {
          reason: "review",
          body,
          jobKey: "another-turn",
          now: clock.now(),
        }),
      );
      await orchestrator.reconcileExecution();
    },
    async notes(body: string) {
      return (await postedTexts(db)).filter((posted) => posted.body === body).length;
    },
    lastPublication() {
      const result = JSON.parse(readFileSync(implementResult, "utf8")) as {
        artifact?: { text?: string };
      };
      return result.artifact?.text;
    },
    async close() {
      await orchestrator.shutdown();
      await closeDb();
      await layout.cleanup();
    },
  };
}

async function outboxIdle(outbox: OutboxDispatcher): Promise<void> {
  for (let round = 0; round < 20; round++) {
    const claimed = await outbox.tick();
    await outbox.idle();
    if (claimed.length === 0) return;
  }
}

function leaseActiveRun(db: Db): Promise<string> {
  return (async () => {
    for (let attempt = 0; attempt < 2000; attempt += 1) {
      const item = (await listWorkItems(db))[0];
      const run = item?.currentRunId ? await getRun(db, item.currentRunId) : null;
      if (run?.status === "active")
        return await seedRunnerLease(db, run.id, { teardownConfirmed: true });
      await Bun.sleep(10);
    }
    throw new Error("implement run did not become active");
  })();
}

async function repoLayout(policy: string) {
  const root = await mkdtemp(path.join(tmpdir(), "paws-visual-review-"));
  const bare = path.join(root, "origin.git");
  const clone = path.join(root, "seed");
  const pawsRoot = path.join(root, "paws");
  const home = path.join(root, "home");
  await mkdir(home, { recursive: true });
  await mkdir(pawsRoot, { recursive: true });
  await copySeededRepo(
    { ".agents/closeout.yaml": policy, "README.md": "paws demo\n" },
    bare,
    clone,
  );
  return { root, bare, pawsRoot, home, cleanup: () => rm(root, { recursive: true, force: true }) };
}

test("a real stage asks through normal Closeout, resumes on human approval, and spends no fix turn", async () => {
  let invocations = 0;
  const f = await pausedForReview({
    stage: stage(["storeEvidence"], async (_input, context) => {
      invocations++;
      const evidence = [];
      for (const [name, rgb] of [
        ["desktop", 0x222222],
        ["phone", 0x333333],
      ] as const) {
        const source = new Blob([new Uint8Array(screenshotPng(100, 100, [], rgb))], {
          type: "image/png",
        });
        evidence.push(await context.storeEvidence({ displayName: name, source }));
      }
      return {
        kind: "needs_approval",
        question: "Is this right?",
        show: evidence.map((file, index) => ({ kind: "image", title: `Picture ${index}`, file })),
      };
    }),
    implement(worktree, n) {
      if (n === 1) writeFileSync(path.join(worktree, "README.md"), "updated screen\n");
      return [];
    },
  });
  try {
    const item = (await listWorkItems(f.db))[0]!;
    expect(item.state).toBe("awaiting_input");
    const question = (await findOpenQuestion(f.db, item.sessionId))!;
    expect(question.kind).toBe("link");
    const stored = await listEvidence(f.db, item.id);
    expect((await getVisualReview(f.db, question.id))?.evidenceIds.sort()).toEqual(
      stored.map(({ id }) => id).sort(),
    );
    expect(f.github.opened).toHaveLength(0);
    expect(f.prompts).toHaveLength(1);
    expect(invocations).toBe(1);

    // Why: A Paws that stopped while it verified starts the verification again.
    await reverifyNow(f.db, item.id, "interrupted");
    await f.driveUntil(async () => (await getWorkItem(f.db, item.id))?.state === "awaiting_input");
    expect((await findOpenQuestion(f.db, item.sessionId))?.id).toBe(question.id);
    expect(await f.questions()).toHaveLength(1);
    expect(invocations).toBe(1);

    expect(await f.approve("stranger")).not.toBe("answered");
    expect(await f.approve()).toBe("answered");
    await f.driveUntil(() => f.github.opened.length === 1);
    expect(invocations).toBe(1);
    expect(f.prompts).toHaveLength(1);
    expect(await getVisualReview(f.db, question.id)).toMatchObject({
      checkId: "visual-proof",
      outcome: "accepted",
      answeredBy: STARTER,
      answeredAt: expect.any(Number),
      approval: { question: "Is this right?", show: [{ file: { id: stored[0]!.id } }, {}] },
    });
    expect(await f.pullBody()).toContain(
      `"Is this right?" Approved by Ada in Paws for ${(await getVisualReview(f.db, question.id))!.headCommit!.slice(0, 7)}.`,
    );
  } finally {
    await f.close();
  }
}, 180_000);

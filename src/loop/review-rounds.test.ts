import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { JOB_KIND } from "../core";
import {
  applyWorkItemEvent,
  beginImplementRun,
  getLinkAsk,
  getWorkItem,
  insertQueuedItem,
  listJobs,
  listOutbox,
  type CloseoutProgressRecord,
  type CloseoutStepRecord,
  type LinkAskRounds,
} from "../db";
import { getQuestion } from "../questions";
import { saveSchedulingContextSteps } from "../scheduler";
import { recoveryOptions } from "./closeout-recovery";
import { decideLinkAsk, guideLinkAsk } from "./link-ask";
import {
  askReviewRounds,
  newP1sInLatestRound,
  newP1sTwoRoundsRunning,
  reviewRoundLimit,
  splitRecommendation,
} from "./review-rounds";
import { seed } from "../../test/pglite-fixtures";
import { tempStore } from "../../test/pglite";

const NOW = 1_700_000_000_000;
const HEAD = "4b317d5aa1b2c3d4e5f6";
const BASELINE = ["review:independent-review:1", "review:independent-review:2"];

const ROUNDS: LinkAskRounds = {
  rounds: [
    { head: "1111111aaaa", findings: 3 },
    { head: "2222222bbbb", findings: 2 },
    { head: "3333333cccc", findings: 2 },
    { head: HEAD, findings: 2 },
  ],
  open: [
    { severity: "P1", location: "src/auth/session.ts:42", bugClass: "unchecked null" },
    { severity: "P2", location: "src/auth/token.ts:9", bugClass: "missing await" },
  ],
  bugClass: "unchecked null",
  limit: 4,
  handoff: "- review independent-review P1 at src/auth/session.ts:42: unchecked null",
};

const open: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const close of open.splice(0)) await close();
});

async function asked(findings?: string) {
  const { db, close } = await tempStore();
  open.push(close);
  const item = await insertQueuedItem(db, { id: "PAS-759", sessionKey: "ses_1", title: "Rounds" });
  await beginImplementRun(db, item.id, NOW - 10);
  await applyWorkItemEvent(db, item.id, "turn_ended");
  await seed(
    db,
    (q) =>
      q.orm
        .update(q.t.workItem)
        .set({ delegatedBy: "delegator" })
        .where(eq(q.t.workItem.id, item.id)),
    (q) =>
      q.orm
        .insert(q.t.workspace)
        .values({ id: "ws", linearOrganizationId: "org", name: "Kyku", createdAt: NOW }),
    (q) =>
      q.orm.insert(q.t.workspaceUser).values({
        id: "user-lead",
        linearUserId: "lead",
        name: "Lea",
        email: "lea@example.com",
      }),
  );
  await db.run((q) =>
    saveSchedulingContextSteps(q, { itemId: item.id, projectId: "project", projectLeadId: "lead" }),
  );
  const question = (await askReviewRounds(db, {
    item: (await getWorkItem(db, item.id))!,
    help: {
      itemId: item.id,
      taskId: item.id,
      base: "base",
      head: HEAD,
      policyDigest: "digest",
      failedChecks: ["independent-review"],
      retryBaseline: BASELINE,
      summary: "Closeout: exhausted",
    },
    rounds: ROUNDS,
    ...(findings ? { findings } : {}),
    publicUrl: "https://paws.example",
    now: NOW,
  }))!;
  return { db, itemId: item.id, question };
}

const actor = { workspaceId: "ws", userId: "user-lead", name: "Lea" };

async function handoff(db: Awaited<ReturnType<typeof asked>>["db"]): Promise<string> {
  const resume = (await listJobs(db)).find((job) => job.queue === JOB_KIND.resume)!;
  return (resume.payload as { handoff: string }).handoff;
}

test("the limit comes from the exhausted review check", () => {
  expect(reviewRoundLimit("4 of 4 allowed failed review attempts used. Stop retrying.")).toBe(4);
  expect(reviewRoundLimit("src/a.ts:1 failed in 3 of 3 allowed review attempts.")).toBeNull();
  expect(reviewRoundLimit(undefined)).toBeNull();
});

test("one elicitation with options names the recurring bug class and links to the item", async () => {
  const { db, itemId, question } = await asked();
  expect((await getWorkItem(db, itemId))?.state).toBe("awaiting_input");
  expect(await getLinkAsk(db, question.id)).toMatchObject({
    kind: "rounds",
    rounds: ROUNDS,
  });
  const elicitations = (await listOutbox(db)).filter((row) => row.op === "elicitation");
  expect(elicitations).toHaveLength(1);
  const payload = elicitations[0]!.payload as { body: string; options: unknown[] };
  expect(payload.options).toEqual(["Allow more rounds", "Rethink the approach", "Stop"]);
  expect(payload.body).toBe(
    [
      '**Review rounds ran out on 4b317d5.**\nThe independent review failed 4 rounds and 2 findings are still open. The class of bug that keeps coming back is "unchecked null" (1 of 2 open findings). Rethink the approach, keep going, or stop.',
      "Decide in Paws: https://paws.example/dashboard/issues/PAS-759#review-rounds",
      "Choose an option above, or reply to send the agent guidance.",
    ].join("\n\n"),
  );
  const links = (await listOutbox(db)).filter((row) => row.op === "linear.session.links");
  expect(links.map((row) => row.payload)).toEqual([
    {
      sessionId: "ses_1",
      addedExternalUrls: [
        {
          label: "Answer question",
          url: "https://paws.example/dashboard/issues/PAS-759#review-rounds",
        },
      ],
    },
  ]);
  // Nobody answered yet, so no new round budget.
  expect((await recoveryOptions(db, itemId)).retryBaseline).toEqual([]);
});

test("the question lists the open findings' text without changing the dashboard detail", async () => {
  const findings =
    "- review independent-review P1 at src/auth/session.ts:42: unchecked null: the session is read before the check. (session.ts:42)";
  const { db, question } = await asked(findings);
  const body = (
    (await listOutbox(db)).find((row) => row.op === "elicitation")!.payload as {
      body: string;
    }
  ).body;
  expect(body).toContain(findings);
  expect(body.indexOf(findings)).toBeLessThan(body.indexOf("Decide in Paws:"));
  expect((await getLinkAsk(db, question.id))?.detail).not.toContain(findings);
});

test("Rethink the approach restarts the item with the findings, the note and a new round budget", async () => {
  const { db, itemId, question } = await asked();
  expect(
    await decideLinkAsk(db, {
      questionId: question.id,
      decision: "rethink",
      note: "Validate the session once at the boundary.",
      answeredBy: "lead",
      actor,
      now: NOW + 100,
    }),
  ).toBe("answered");
  expect(await getLinkAsk(db, question.id)).toMatchObject({
    decision: "rethink",
    decidedBy: "lead",
    closedReason: "decided",
  });
  expect((await getWorkItem(db, itemId))?.state).toBe("queued");
  const body = await handoff(db);
  expect(body).toContain("A person asked you to rethink the approach");
  expect(body).toContain("(most are unchecked null)");
  expect(body).toContain("Note from the person: Validate the session once at the boundary.");
  expect(body).toContain(ROUNDS.handoff);
  expect((await recoveryOptions(db, itemId)).retryBaseline).toEqual(BASELINE);
  expect(
    await db.run((q) =>
      q.all(
        q.orm.select({ action: q.t.workspaceAccessAudit.action }).from(q.t.workspaceAccessAudit),
      ),
    ),
  ).toEqual([{ action: "decision.rounds.rethink" }]);
});

test("Rethink the approach needs no note", async () => {
  const { db, itemId, question } = await asked();
  expect(
    await decideLinkAsk(db, {
      questionId: question.id,
      decision: "rethink",
      note: null,
      answeredBy: "delegator",
      actor,
      now: NOW + 100,
    }),
  ).toBe("answered");
  expect((await getWorkItem(db, itemId))?.state).toBe("queued");
  expect(await handoff(db)).not.toContain("Note from the person");
});

test("Keep going restarts the item with four more rounds", async () => {
  const { db, itemId, question } = await asked();
  expect(
    await decideLinkAsk(db, {
      questionId: question.id,
      decision: "continue",
      note: null,
      answeredBy: "lead",
      actor,
      now: NOW + 100,
    }),
  ).toBe("answered");
  expect((await getWorkItem(db, itemId))?.state).toBe("queued");
  expect(await handoff(db)).toContain(
    "A person allowed 4 more review rounds: fix the open findings.",
  );
  expect((await recoveryOptions(db, itemId)).retryBaseline).toEqual(BASELINE);
  const notes = (await listOutbox(db)).filter((row) =>
    row.idempotencyKey.startsWith("link-ask-decided:"),
  );
  expect(notes.map((row) => (row.payload as { body: string }).body)).toEqual([
    "Lea allowed 4 more review rounds in Paws.",
  ]);
});

test("Stop ends the item as asked and sends nothing back to the agent", async () => {
  const { db, itemId, question } = await asked();
  expect(
    await decideLinkAsk(db, {
      questionId: question.id,
      decision: "stop",
      note: null,
      answeredBy: "lead",
      actor,
      now: NOW + 100,
    }),
  ).toBe("answered");
  expect((await getWorkItem(db, itemId))?.state).toBe("failed");
  expect((await listJobs(db)).some((job) => job.queue === JOB_KIND.resume)).toBe(false);
  const failure = (await listOutbox(db)).find((row) =>
    row.idempotencyKey.includes(":closeout:review_rounds"),
  )!;
  expect((failure.payload as { body: string }).body).toContain(
    "Stopped after 4 failed review rounds, as Lea asked in Paws.",
  );
});

test("a decision of another kind does not fit a rounds ask", async () => {
  const { db, itemId, question } = await asked();
  for (const decision of ["approve", "changes", "answer"] as const)
    expect(
      await decideLinkAsk(db, {
        questionId: question.id,
        decision,
        note: "note",
        answeredBy: "lead",
        actor,
        now: NOW + 100,
      }),
    ).toBe("rejected");
  expect((await getWorkItem(db, itemId))?.state).toBe("awaiting_input");
});

test("someone who did not delegate and does not lead the project cannot stop the item", async () => {
  const { db, itemId, question } = await asked();
  expect(
    await decideLinkAsk(db, {
      questionId: question.id,
      decision: "stop",
      note: null,
      answeredBy: "someone-else",
      actor,
      now: NOW + 100,
    }),
  ).toBe("forbidden");
  expect((await getWorkItem(db, itemId))?.state).toBe("awaiting_input");
});

test("a reply in Linear is Rethink the approach with the reply as the note", async () => {
  const { db, itemId, question } = await asked();
  expect(
    await guideLinkAsk(db, {
      questionId: question.id,
      eventKey: "activity:reply",
      body: "Stop patching; move the check into the middleware.",
      answeredBy: "delegator",
      now: NOW + 100,
    }),
  ).toBe(true);
  expect(await getLinkAsk(db, question.id)).toMatchObject({
    decision: "rethink",
    note: "Stop patching; move the check into the middleware.",
    decidedBy: "delegator",
    closedReason: "decided",
  });
  expect((await getQuestion(db, question.id))?.answer).toBe(
    "rethink: Stop patching; move the check into the middleware.",
  );
  expect((await getWorkItem(db, itemId))?.state).toBe("queued");
  const body = await handoff(db);
  expect(body).toContain("A person asked you to rethink the approach");
  expect(body).toContain(
    "Note from the person: Stop patching; move the check into the middleware.",
  );
  expect(body).toContain(ROUNDS.handoff);
  expect((await recoveryOptions(db, itemId)).retryBaseline).toEqual(BASELINE);
  const notes = (await listOutbox(db)).filter((row) =>
    row.idempotencyKey.startsWith("link-ask-guidance:"),
  );
  expect(notes.map((row) => (row.payload as { body: string }).body)).toEqual([
    "Sent your reply to the agent: it rethinks the approach with the open findings and a new round budget.",
  ]);
  // The page cannot decide again once the reply did.
  expect(
    await decideLinkAsk(db, {
      questionId: question.id,
      decision: "stop",
      note: null,
      answeredBy: "lead",
      actor,
      now: NOW + 200,
    }),
  ).toBe("rejected");
});

function round(head: string, at: number, spec: string, extra: Partial<CloseoutStepRecord> = {}) {
  const found = spec.split(" ").map((entry) => entry.split("@") as [string, string]);
  const step = {
    ...{ id: "independent-review", kind: "review", state: "failed", failOn: "P1" },
    findings: found.map(([severity, location]) => `${severity} ${location}: x`).join("\n"),
    findingSeverities: found.map(([severity]) => severity.slice(0, 2)),
    findingLocations: found.map(([, location]) => location),
    preExisting: found.flatMap(([severity], index) => (severity.endsWith("*") ? [index] : [])),
    ...extra,
  } as CloseoutStepRecord;
  return {
    ...{ id: head, itemId: "item", taskId: "task", base: "base", head, policyDigest: "p" },
    ...{ policyPath: null, decision: "rejected", startedAt: at, updatedAt: at, finishedAt: at },
    steps: [step],
  } as CloseoutProgressRecord;
}

const series = (...names: string[]) =>
  names.map((name, at) => round(`h${at + 1}`, at + 2, `P1@${name}.ts:1`));
const after = (since: number | null, runs: CloseoutProgressRecord[], head = runs.at(-1)!.head) =>
  newP1sTwoRoundsRunning(runs, "item", head, since);
const detect = (...runs: CloseoutProgressRecord[]) => after(null, runs);

test("two failed rounds in a row count only when each adds a P1 at a new location", () => {
  const a = round("h1", 1, "P1@a.ts:1");
  const passed = round("h2", 2, "P2@x.ts:1", { state: "passed" });
  expect(detect(a, round("h2", 2, "P1@b.ts:2"))).toBe(2);
  expect(detect(a, round("h2", 2, "P1@a.ts:1", { findingLocations: [" a.ts:1 "] }))).toBeNull();
  expect(detect(a, round("h2", 2, "P1@a.ts:1 P2@c.ts:3"))).toBeNull();
  expect(detect(a, passed, round("h3", 3, "P1@b.ts:2"))).toBeNull();
  expect(detect(a, round("h2", 2, "P0@z.ts:1 P1*@b.ts:2"))).toBeNull();
  expect(detect(a, round("h2", 2, "P0@z.ts:1 P1@b.ts:2", { failOn: "P0" }))).toBe(2);
  const findings = "P1 a.ts:1: lost\nP1 x.ts:9: looks like a header\nP1 b.ts:2: wrong";
  const second = round("h2", 2, "P1@a.ts:1 P1@b.ts:2", { findings });
  expect(detect(round("h1", 1, "P1@a.ts:1 P1@b.ts:2"), second)).toBeNull();
});

test("rounds at or before the reset are dropped from the count and the comparison", () => {
  const runs = [...series("a", "b"), round("h3", 4, "P1@b.ts:1"), round("h4", 5, "P1@c.ts:3")];
  expect(detect(...runs.slice(0, 3))).toBeNull();
  expect(after(3, runs)).toBe(2);
  expect(after(4, runs)).toBeNull();
  const reopened = { ...round("h1", 25, "P1@a.ts:1"), startedAt: 10 };
  expect(after(20, [reopened, round("h2", 40, "P1@b.ts:2")])).toBeNull();
  expect(after(20, [reopened, round("h2", 40, "P1@b.ts:2"), round("h3", 50, "P1@c.ts:3")])).toBe(2);
});

test("rounds share the head run's item, task and policy, and the latest decided run per head wins", () => {
  const other = { ...round("h1", 1, "P1@a.ts:1"), taskId: "other" };
  const superseded = { ...round("h2", 3, "P1@a.ts:1"), decision: "superseded" };
  const runs = [other, round("h2", 2, "P1@b.ts:2"), superseded, round("h3", 4, "P1@c.ts:3")];
  expect(detect(...runs)).toBe(2);
  expect(detect(...runs, round("h2", 5, "P1@c.ts:3"))).toBeNull();
  const b2 = { ...round("h2", 2, "P1@b.ts:2"), taskId: "", base: "b2" };
  expect(detect({ ...round("h1", 1, "P1@a.ts:1"), taskId: "" }, b2)).toBeNull();
  expect(detect({ ...round("h1", 1, "P1@a.ts:1"), taskId: "", base: "b2" }, b2)).toBe(2);
  expect(detect({ ...round("h1", 1, "P1@a.ts:1"), base: "b2" }, b2)).toBe(2);
  expect(detect({ ...round("h1", 1, "P1@a.ts:1"), taskId: "b2" }, b2)).toBeNull();
  const elsewhere = (run: CloseoutProgressRecord) => ({ ...run, itemId: "x" });
  const own = series("a", "a", "b");
  const later = elsewhere(round("h1", 9, "P1@c.ts:3"));
  expect(after(null, [...own, later], "h3")).toBeNull();
  const policyB = { ...round("h3", 9, "P1@c.ts:3"), policyDigest: "q" };
  expect(after(null, [...series("a", "b"), policyB], "h2")).toBe(2);
  expect(after(null, [...series("a", "b"), policyB], "h1")).toBeNull();
  const pending = { ...round("h3", 9, "P1@c.ts:3"), decision: "running" };
  expect(after(null, [...series("a", "b"), pending], "h3")).toBeNull();
  expect(detect(elsewhere(own[0]!), ...own.slice(1))).toBe(2);
  expect(detect(...own.slice(1), elsewhere(round("h3", 9, "P1@b.ts:2")))).toBe(2);
  const unsealed = { ...round("h1", 1, "P1@a.ts:1"), decision: "running" };
  expect(detect(unsealed, round("h2", 2, "P1@b.ts:2"))).toBeNull();
  const exhausted = round("h2", 2, "P1@b.ts:2", { state: "exhausted" });
  expect(detect(round("h1", 1, "P1@a.ts:1"), exhausted)).toBeNull();
});

test("unknown locations block only the comparisons that need them", () => {
  const legacy = round("h0", 1, "P1@a.ts:1", { findingLocations: null });
  const known = series("a", "b", "c");
  expect(detect(legacy, ...known.slice(0, 2))).toBeNull();
  expect(detect(legacy, ...known)).toBe(4);
  expect(after(1, [legacy, ...known.slice(0, 2)])).toBe(2);
  const blocked = round("h1", 1, "P1@a.ts:1");
  blocked.steps.push(
    round("h1", 1, "P2@b.ts:2", { id: "security-review", state: "blocked" }).steps[0]!,
  );
  expect(detect(blocked, round("h2", 2, "P1@b.ts:2"))).toBeNull();
  const redacted = round("h1", 1, "P1@b.ts:1 P1@d.ts:4", { findingLocations: [null, "d.ts:4"] });
  expect(detect(redacted, ...known.slice(1))).toBeNull();
  const hidden = round("h2", 2, "P0@z.ts:1 P1@b.ts:1", { findingLocations: [null, "b.ts:1"] });
  expect(detect(round("h1", 1, "P1@a.ts:1"), hidden)).toBe(2);
});

test("Split is recommended over 600 lines or after new P1s, and only when Split is offered", () => {
  const last = (lines?: number) => [
    { head: "h1", findings: 1, lines: 100 },
    { head: "h2", findings: 1, lines },
  ];
  const recommend = (lines: number | undefined, newP1s: boolean, split?: number) =>
    splitRecommendation(
      { rounds: last(lines), ...(split === 0 ? {} : { split: split ?? 3 }) },
      newP1s,
    );
  expect(recommend(840, false)).toBe("The last round's diff is 840 lines.");
  expect(recommend(840, true)).toBe("The last round's diff is 840 lines.");
  expect(recommend(600, false)).toBeUndefined();
  expect(recommend(600, true)).toBe("The last round found new P1s.");
  expect(recommend(undefined, true)).toBe("The last round found new P1s.");
  expect(recommend(undefined, false)).toBeUndefined();
  expect(recommend(840, true, 0)).toBeUndefined();
  const exhausted = (head: string, at: number, spec: string) =>
    round(head, at, spec, { state: "exhausted" });
  const fresh = (...runs: CloseoutProgressRecord[]) =>
    newP1sInLatestRound(runs, "item", runs.at(-1)!.head);
  expect(fresh(...series("a", "b"))).toBe(true);
  expect(fresh(...series("a", "a"))).toBe(false);
  // The budget-ending round is published as exhausted with its findings.
  expect(fresh(round("h1", 1, "P1@a.ts:1"), exhausted("h2", 2, "P1@b.ts:2"))).toBe(true);
  expect(fresh(round("h1", 1, "P1@a.ts:1"), round("h2", 2, "P1@a.ts:1 P2@c.ts:3"))).toBe(false);
});

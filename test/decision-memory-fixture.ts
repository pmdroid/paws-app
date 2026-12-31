import { openStoreWithAgents } from "./agent-facts";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import {
  applyWorkItemEvent,
  bindWorkItemRepository,
  getWorkItem,
  listJobs,
  type Db,
} from "../src/db";
import { changeDecision, listDecisions, suggestDecisionsSteps } from "../src/decisions";
import { getQuestion } from "../src/questions";
import { jsonValue, seed } from "./pglite-fixtures";
import { answerQuestionPg, openQuestionPg } from "./questions";
import { createExecutionControlsFixturePg } from "./local/execution-controls";
import { pgliteServer } from "./pglite";

async function resumeJobs(db: Db): Promise<number> {
  return (await listJobs(db)).filter((job) => job.queue === "run.resume").length;
}

function setPaths(db: Db, paths: string[]): Promise<void> {
  return seed(db, (q) =>
    q.orm
      .update(q.t.workItemScheduling)
      .set({ paths: jsonValue(q, paths) })
      .where(eq(q.t.workItemScheduling.itemId, "controlled")),
  );
}

export async function decisionFixture(root: string) {
  const server = await pgliteServer();
  const fixture = await createExecutionControlsFixturePg(root, {
    database: { db: server.store, close: server.close },
  });
  await seed(fixture.db, (q) =>
    q.orm
      .update(q.t.linearSession)
      .set({ activeItemId: "controlled" })
      .where(eq(q.t.linearSession.sessionId, "session-controlled")),
  );
  await bindWorkItemRepository(fixture.db, "controlled", {
    owner: "fixture",
    repo: "allowed",
    remoteUrl: "https://example.invalid/fixture/allowed",
  });
  const question = await openQuestionPg(fixture.db, {
    itemId: "controlled",
    sessionId: "session-controlled",
    body: "Which pagination format?",
    now: Date.now() - 2000,
  });
  await answerQuestionPg(fixture.db, question.id, {
    answer: "Use cursor pagination and the existing response format.",
    answeredBy: "member",
  });
  return { ...fixture, url: server.url, question: (await getQuestion(fixture.db, question.id))! };
}

export async function probeDecisionMemory(root: string) {
  const f = await decisionFixture(root);
  const observations: string[] = [];
  const actor = { workspaceId: "workspace", userId: "member", clientId: "client" };
  const call = (body?: unknown, identity = "member", headers = {}) =>
    fetch(`${f.origin}/api/workspaces/decisions`, {
      method: body ? "POST" : "GET",
      headers: { ...f.headers(identity), ...headers },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  const input = {
    questionId: f.question.id,
    statement: f.question.answer,
    scopeGlobs: ["**"],
    tags: ["pagination"],
  };
  try {
    assert.equal((await call(input, "inactive")).status, 401);
    assert.equal((await call(input, "outside")).status, 400);
    assert.equal((await call(input, "member", { "x-paws-csrf": "invalid" })).status, 403);
    assert.equal((await call(input, "member", { origin: "https://other.invalid" })).status, 403);
    observations.push("Current membership, source access, Origin and CSRF guard saving");
    const saved = await call(input);
    assert.equal(saved.status, 200, await saved.clone().text());
    const { id } = (await saved.json()) as { id: string };
    assert.equal((await call(input)).status, 400);
    assert.deepEqual(
      ((await (await call(undefined, "outside")).json()) as { decisions: unknown[] }).decisions,
      [],
    );
    assert.equal((await listDecisions(f.db, actor, "pagination"))[0]?.id, id);
    const pending = await openQuestionPg(f.db, {
      itemId: "controlled",
      sessionId: "session-controlled",
      body: "Which pagination format?",
      runId: f.runId,
      now: Date.now() - 1000,
    });
    await applyWorkItemEvent(f.db, "controlled", "blocking_question");
    const suggest = (questionId: string, body: string) =>
      f.db.run((q) => suggestDecisionsSteps(q, questionId, body));
    const options = await suggest(pending.id, pending.body);
    assert.equal(options.length, 1);
    assert.equal((await getQuestion(f.db, pending.id))?.status, "open");
    assert.equal((await getWorkItem(f.db, "controlled"))?.state, "awaiting_input");
    assert.equal(await resumeJobs(f.db), 0);
    observations.push("Search and persisted suggestions leave work awaiting human input");
    await changeDecision(
      f.db,
      actor,
      {
        id,
        revision: 1,
        statement: "Use cursor pagination.",
        scopeGlobs: ["src/api/**"],
        tags: [],
      },
      Date.now(),
    );
    const corrected = await suggest(pending.id, pending.body);
    assert.equal(corrected.length, 0);
    assert.equal((await getQuestion(f.db, pending.id))?.status, "open");
    assert.equal((await getWorkItem(f.db, "controlled"))?.state, "awaiting_input");
    observations.push("A corrected scope ends old suggestions without changing the waiting answer");
    await answerQuestionPg(f.db, pending.id, {
      answer: "Use cursor pagination.",
      answeredBy: "member",
    });
    const next = await openQuestionPg(f.db, {
      itemId: "controlled",
      sessionId: "session-controlled",
      body: "Which pagination format?",
      now: Date.now() - 500,
    });
    assert.equal((await suggest(next.id, next.body)).length, 0);
    await seed(
      f.db,
      (q) =>
        q.orm
          .update(q.t.workItem)
          .set({
            brief: jsonValue(q, { issue: { description: "paths: src/api/pagination.ts" } }),
          })
          .where(eq(q.t.workItem.id, "controlled")),
      (q) => q.orm.insert(q.t.workItemScheduling).values({ itemId: "controlled", projectKnown: 0 }),
    );
    assert.equal((await suggest(next.id, next.body)).length, 1);
    await setPaths(f.db, ["src/dashboard/index.ts"]);
    assert.equal((await suggest(next.id, next.body)).length, 0);
    await setPaths(f.db, ["src/api/pagination.ts"]);
    assert.equal((await suggest(next.id, next.body))[0]?.statement, "Use cursor pagination.");
    const second = await openStoreWithAgents({ url: f.url, pgliteDir: "" });
    assert.equal((await listDecisions(second.store, actor))[0]?.shown, 2);
    await second.close();
    assert.equal((await getQuestion(f.db, next.id))?.status, "open");
    assert.equal(await resumeJobs(f.db), 0);
    observations.push("Suggestions survive reopening the database and schedule no resume");
    await answerQuestionPg(f.db, next.id, {
      answer: "Use cursor pagination.",
      answeredBy: "member",
    });
    await changeDecision(f.db, actor, { id, revision: 2, retire: true }, Date.now());
    const retired = await openQuestionPg(f.db, {
      itemId: "controlled",
      sessionId: "session-controlled",
      body: "pagination",
    });
    assert.equal((await suggest(retired.id, retired.body)).length, 0);
    assert.equal((await listDecisions(f.db, actor))[0]?.retiredAt !== null, true);
    observations.push("Retired decisions remain auditable and are excluded from suggestions");
    await seed(f.db, (q) =>
      q.orm
        .delete(q.t.workspaceRepository)
        .where(eq(q.t.workspaceRepository.workspaceId, "workspace")),
    );
    assert.deepEqual(await listDecisions(f.db, actor), []);
    writeFileSync(join(root, "observations.json"), JSON.stringify(observations, null, 2));
    return observations;
  } finally {
    await f.close();
  }
}

import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { eq } from "drizzle-orm";
import { FakeClock, JOB_KIND } from "../../src/core";
import {
  beginImplementRun,
  getRun,
  getWorkItem,
  insertQueuedItem,
  insertWorkItemFileSteps,
  JobLoop,
  listJobs,
  OutboxDispatcher,
  prepareShutdown,
  recoverOnStartup,
  saveConversation,
  saveTaskMode,
  workItemFilesSteps,
} from "../../src/db";
import { Orchestrator } from "../../src/loop";
import { tempStore } from "../pglite";
import { seed } from "../pglite-fixtures";
import { postedTexts } from "../start-work";

export async function probeResponseTaskRecovery(root: string) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const observations = [];
  for (const mode of ["answer", "artifact"] as const) {
    const home = join(root, mode);
    mkdirSync(home, { mode: 0o700 });
    const { db, close } = await tempStore();
    const clock = new FakeClock(1000);
    const item = await insertQueuedItem(db, { id: `item-${mode}` });
    await seed(db, (q) =>
      q.orm
        .update(q.t.workItem)
        .set({ linearIssueId: null, sessionKey: null })
        .where(eq(q.t.workItem.id, item.id)),
    );
    const { run } = await beginImplementRun(db, item.id, clock.now(), undefined, "claude");
    await saveTaskMode(db, item.id, mode);
    await saveConversation(
      db,
      item.id,
      JSON.stringify([{ kind: "request", body: "The user answered: use the Create VM page." }]),
      null,
    );
    if (mode === "artifact") {
      await db.run((q) =>
        insertWorkItemFileSteps(q, {
          id: "published-screenshot",
          itemId: item.id,
          direction: "output",
          source: "agent",
          filename: "screenshot.png",
          mediaType: "image/png",
          sizeBytes: 3,
          sha256: "a".repeat(64),
          addedBy: null,
          grantId: null,
          runId: run.id,
          createdAt: clock.now(),
        }),
      );
    }
    await prepareShutdown(db, clock.now());
    assert.equal((await getWorkItem(db, item.id))?.checkpoint, null);
    const jobs = new JobLoop(db, clock);
    const tracePath = join(home, "agent-trace.json");
    const script = join(home, "agent-script.json");
    writeFileSync(
      script,
      JSON.stringify({
        steps: [
          {
            type: "update",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Completed the requested Create VM response." },
            },
          },
          { type: "end" },
        ],
      }),
    );
    let launches = 0;
    const outputs = () => db.run((q) => workItemFilesSteps(q, item.id, "output"));
    const orchestrator = new Orchestrator({
      store: db,
      jobs,
      clock,
      outbox: new OutboxDispatcher(db, clock),
      pawsRoot: home,
      home,
      launch: () => {
        launches++;
        return {
          command: process.execPath,
          args: [
            resolve(import.meta.dir, "../../src/acp/testing/fake-agent.ts"),
            tracePath,
            script,
          ],
          env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home },
        };
      },
    });
    try {
      assert.deepEqual(await recoverOnStartup(db, clock.now()), [
        { type: "resume", freshSession: true, checkpoint: null },
      ]);
      assert.equal((await getWorkItem(db, item.id))?.recoveryAttempts, 1);
      assert.equal((await getRun(db, run.id))?.status, "active");
      assert.equal(
        (await listJobs(db)).filter(
          (job) => job.queue === JOB_KIND.resume && job.status === "pending",
        ).length,
        1,
      );
      await jobs.tick();
      assert.equal((await getWorkItem(db, item.id))?.state, "completed");
      assert.equal((await getWorkItem(db, item.id))?.checkpoint, null);
      assert.equal(launches, 1);
      const trace = JSON.parse(readFileSync(tracePath, "utf8"));
      assert.match(JSON.stringify(trace.prompts), /The user answered: use the Create VM page/);
      const responses = await postedTexts(db, "response");
      assert.equal(responses.length, 1);
      assert.match(String(responses[0]!.body), /Completed the requested Create VM response/);
      if (mode === "artifact") {
        assert.equal((await outputs()).length, 1);
        assert.match(String(responses[0]!.body), /\/api\/work\/files\/published-screenshot/);
      }
      assert.deepEqual(await recoverOnStartup(db, clock.now()), []);
      observations.push({
        mode,
        passed: true,
        launches,
        state: "completed",
        gitCheckpoint: null,
        priorAnswerPreserved: true,
        publishedArtifacts: (await outputs()).length,
      });
    } finally {
      await orchestrator.shutdown();
      await close();
    }
  }
  writeFileSync(join(root, "observations.json"), JSON.stringify(observations, null, 2));
  return observations;
}

if (import.meta.main) {
  const root = process.argv[2];
  if (!root) throw new Error("Pass a disposable evidence directory");
  console.log(JSON.stringify(await probeResponseTaskRecovery(root)));
}

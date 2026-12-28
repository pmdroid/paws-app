import { askedQuestions, attachTestWork, type TestIssue } from "./start-work";
import { expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import { systemClock } from "../src/core";
import { JobLoop, OutboxDispatcher, getWorkItem, listWorkItems, setJournalSink } from "../src/db";
import { unavailableRemoteExecution } from "../src/index";
import { workspaceAdmission } from "./fake-workspace";
import { policyFixtureRepo, tempHome } from "./helpers";
import { tempStore } from "./pglite";
import { waitFor } from "./wait-for";

test("with a workspace and no paired runner a delegated task retries, then asks for a remote runner", async () => {
  const home = tempHome();
  const { db, close } = await tempStore();
  const issues: TestIssue[] = [
    {
      id: "issue",
      identifier: "ENG-1",
      title: "Explain the queue",
      description: null,
    },
  ];
  const lines: string[] = [];
  const restore = setJournalSink((line) => lines.push(line));
  const stderr = spyOn(console, "error").mockImplementation(() => {});
  const jobs = new JobLoop(db, systemClock);
  const outbox = new OutboxDispatcher(db, systemClock);
  const orchestrator = attachTestWork({
    store: db,
    jobs,
    outbox,
    home,
    pawsRoot: home,
    issues,
    repositories: [
      { owner: "acme", repo: "widgets", remoteUrl: policyFixtureRepo(join(home, "origin")) },
    ],
    retryBaseMs: 10,
    admission: workspaceAdmission(db),
    launch: () => ({ command: "false" }),
    remoteExecution: unavailableRemoteExecution(),
  });
  try {
    await orchestrator.startIssue();
    const itemId = (await listWorkItems(db))[0]!.id;
    await orchestrator.reconcileExecution();
    await waitFor(
      async () => {
        await jobs.tick();
        await outbox.tick();
        return (await getWorkItem(db, itemId))?.state === "awaiting_input";
      },
      { timeoutMs: 20_000 },
    );
    await outbox.idle();
    expect(lines).not.toContain("item ENG-1 failed: answer_error");
    expect((await askedQuestions(db)).map((question) => question.body).join("\n")).toContain(
      "Paws couldn't start the agent after 3 tries: A remote runner is required.",
    );
  } finally {
    await orchestrator.shutdown().catch(() => undefined);
    await outbox.idle();
    stderr.mockRestore();
    restore();
    await close();
  }
}, 60_000);

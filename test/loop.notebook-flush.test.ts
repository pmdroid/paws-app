import { generateKeyPairSync } from "node:crypto";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { expect, test } from "bun:test";
import type { FakeScript, FakeStep } from "../src/acp/testing/script";
import { createCloseoutGate } from "../src/closeout";
import { writeExperimentalSettings } from "../src/config";
import { systemClock } from "../src/core";
import { JobLoop, OutboxDispatcher } from "../src/db";
import { notebookChanges, readNotebook } from "../src/notebook";
import { createFakeGitHub } from "../packages/plugin-github/src/github";
import {
  emptyReview,
  githubClient,
  repoLayout,
  stateOfPg,
  tickWithRestartsPg,
  writeOk,
} from "./e2e-harness";
import { workspaceAdmission } from "./fake-workspace";
import { useFixtureAgents } from "./fixture-agents";
import { forGitHub } from "./github-repository";
import { tempStore } from "./pglite";
import { attachTestWork, testWorkItem, TEST_STARTER, TEST_WORKSPACE } from "./start-work";

const fakeAgent = new URL("../src/acp/testing/fake-agent.ts", import.meta.url).pathname;
const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});
const scope = { workspaceId: TEST_WORKSPACE, kind: "repository", id: "pmdroid/paws-demo" } as const;
const note = (content: string): FakeStep => ({
  type: "host_tool",
  name: "notebook",
  arguments: { notebook: "repository", operations: [{ action: "add", content }] },
});

async function work(setup: { on: boolean; during?: FakeStep[]; after?: FakeStep[] }) {
  const layout = await repoLayout("paws-notebook-flush-");
  const { db, close } = await tempStore();
  const jobs = new JobLoop(db, systemClock);
  const github = createFakeGitHub();
  const purposes: string[] = [];
  const lines: string[] = [];
  const settings = useFixtureAgents(layout.pawsRoot, {
    implementer: { agent: "claude", model: "test-claude-model" },
    reviewer: { agent: "codex", model: "test-codex-model" },
  });
  if (setup.on) await writeExperimentalSettings(layout.pawsRoot, { notebookFlush: true });
  const orchestrator = attachTestWork({
    store: db,
    issues: [{ id: "issue", identifier: "ENG-2", title: "Export rows" }],
    admission: workspaceAdmission(db),
    jobs,
    outbox: new OutboxDispatcher(db, systemClock),
    pawsRoot: layout.pawsRoot,
    home: layout.home,
    closeoutGate: (options) => createCloseoutGate({ ...options, reviewRetryDelaysMs: [0, 0, 0] }),
    repositories: [{ owner: "pmdroid", repo: "paws-demo", remoteUrl: layout.bare }],
    githubForRepository: forGitHub(() => ({
      appId: "1",
      installationId: "2",
      privateKeyPem: privateKey,
      client: githubClient(layout.bare, github),
    })),
    journal: (line) => lines.push(line),
    launch(input) {
      purposes.push(input.purpose);
      const script: FakeScript =
        input.purpose === "review"
          ? emptyReview()
          : input.purpose === "notebook"
            ? { steps: setup.after ?? [{ type: "end", stopReason: "end_turn" }] }
            : {
                steps: [
                  writeOk(input.worktree),
                  ...(setup.during ?? []),
                  { type: "end", stopReason: "end_turn" },
                ],
              };
      const scriptPath = path.join(layout.root, `script-${purposes.length}.json`);
      const model = input.role === "reviewer" ? "test-codex-model" : "test-claude-model";
      writeFileSync(scriptPath, JSON.stringify({ ...script, model }));
      return { command: process.execPath, args: [fakeAgent, "", scriptPath], env: process.env };
    },
  });
  try {
    await orchestrator.startIssue();
    for (let ticks = 0; ticks < 20; ticks += 1)
      if ((await tickWithRestartsPg(jobs, orchestrator, db)) === null) break;
    return {
      purposes: purposes.filter((purpose) => purpose !== "prepare"),
      outcomes: lines.flatMap((line) => /notebook flush .*outcome=(\w+)/.exec(line)?.[1] ?? []),
      opened: github.opened.length,
      state: await stateOfPg(db, "ENG-2"),
      itemId: (await testWorkItem(db, "ENG-2"))!.id,
      notes: (await readNotebook(db, scope)).entries.map(({ body }) => body),
      changes: await notebookChanges(db, scope),
    };
  } finally {
    await orchestrator.shutdown().catch(() => undefined);
    settings.release();
    await close();
    await layout.cleanup();
  }
}

test("work that left the notebook alone gets one notebook turn before its review", async () => {
  const off = await work({ on: false });
  expect(off.purposes).toEqual(["implement", "review"]);
  const on = await work({
    on: true,
    after: [note("Exports need WAL."), { type: "end", stopReason: "end_turn" }],
  });
  expect(on.purposes).toEqual(["implement", "notebook", "review"]);
  expect(on.outcomes).toEqual(["done"]);
  expect(on.notes).toEqual(["Exports need WAL."]);
  expect(on.changes).toMatchObject([{ itemId: on.itemId, actorId: TEST_STARTER }]);
  expect(on.opened).toBe(1);
  expect(on.state).toBe(off.state);
}, 60_000);

test("work that already used the notebook is reviewed at once, and a failed notebook turn changes nothing", async () => {
  const used = await work({ on: true, during: [note("Found during the work.")] });
  expect(used.purposes).toEqual(["implement", "review"]);
  expect(used.outcomes).toEqual(["used"]);
  expect(used.notes).toEqual(["Found during the work."]);
  const failed = await work({ on: true, after: [{ type: "crash" }] });
  expect(failed.purposes).toEqual(["implement", "notebook", "review"]);
  expect(failed.outcomes).toEqual(["failed"]);
  expect(failed.notes).toEqual([]);
  expect(failed.opened).toBe(1);
  expect(failed.state).toBe(used.state);
}, 60_000);

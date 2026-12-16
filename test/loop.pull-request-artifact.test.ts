import { writeFileSync } from "node:fs";
import path from "node:path";
import { expect, test } from "bun:test";
import { createCloseoutGate } from "../src/closeout";
import { systemClock } from "../src/core";
import {
  getPullRequestText,
  JobLoop,
  listWorkItems,
  OutboxDispatcher,
  updateSettingSectionsSteps,
} from "../src/db";
import { createFakeGitHub, createFakePullRequestArtifacts } from "../src/github";
import { createFakeTracker } from "../src/linear";
import { attachOrchestrator } from "../src/loop";
import { githubClient, repoLayout, tickWithRestartsPg, writeOk } from "./e2e-harness";
import { fakeAgent, linearEvent, PRIVATE_KEY, reviewReporting } from "./loop-e2e-support";
import { workspaceAdmission } from "./fake-workspace";
import { tempStore } from "./pglite";

async function publish(options: { flag: boolean; answer?: { status: number; message?: string } }) {
  const layout = await repoLayout("paws-artifact-");
  const tracker = createFakeTracker([
    {
      linearIssueId: "parent",
      identifier: "ENG-1",
      title: "Add export",
      description: null,
      subIssues: [{ linearIssueId: "iss-2", identifier: "ENG-2", title: "Export rows" }],
    },
  ]);
  const github = createFakeGitHub();
  const artifacts = createFakePullRequestArtifacts();
  artifacts.answer = options.answer ?? null;
  const patches: { body: string }[] = [];
  const journal: string[] = [];
  const { db, close } = await tempStore();
  if (options.flag)
    await db.transaction((q) =>
      updateSettingSectionsSteps(q, ["experimental"], (stored) => ({
        ...stored,
        experimental: { pull_request_artifacts: true },
      })),
    );
  const base = githubClient(layout.bare, github);
  const jobs = new JobLoop(db, systemClock);
  let launches = 0;
  const orchestrator = attachOrchestrator({
    store: db,
    admission: workspaceAdmission(db),
    jobs,
    outbox: new OutboxDispatcher(db, systemClock),
    pawsRoot: layout.pawsRoot,
    closeoutGate: (gate) => createCloseoutGate({ ...gate, reviewRetryDelaysMs: [0, 0, 0] }),
    home: layout.home,
    tracker,
    journal: (line) => journal.push(line),
    repositories: [{ owner: "pmdroid", repo: "paws-demo", remoteUrl: layout.bare }],
    githubForRepository: () => ({
      appId: "1",
      installationId: "2",
      privateKeyPem: PRIVATE_KEY,
      client: {
        async request(request) {
          const answered = artifacts.respond(request);
          if (answered) return answered;
          if (request.method === "PATCH" && /\/pulls\/\d+$/.test(request.path)) {
            patches.push(request.body as { body: string });
            return { status: 200, body: { number: 1 } };
          }
          return base.request(request);
        },
      },
    }),
    launch(input) {
      launches += 1;
      const scriptPath = path.join(layout.root, `script-${launches}.json`);
      const steps =
        input.purpose === "review"
          ? reviewReporting([])
          : [writeOk(input.worktree), { type: "end" as const, stopReason: "end_turn" as const }];
      writeFileSync(
        scriptPath,
        JSON.stringify({
          steps,
          model: input.role === "reviewer" ? "test-codex-model" : "test-claude-model",
        }),
      );
      return { command: process.execPath, args: [fakeAgent, "", scriptPath], env: process.env };
    },
  });
  try {
    await orchestrator.onLinearEvent(linearEvent("created", null, null, "parent"));
    for (let ticks = 0; ticks < 20 && github.opened.length === 0; ticks += 1)
      if ((await tickWithRestartsPg(jobs, orchestrator, db)) === null) break;
    const item = (await listWorkItems(db)).find((each) => each.linearIdentifier === "ENG-2")!;
    return {
      opened: github.opened.map((pull) => pull.body),
      artifacts,
      patches,
      journal: journal.filter((line) => line.includes("orchestrator.pullRequestArtifact")),
      text: await getPullRequestText(db, item.id),
    };
  } finally {
    await close();
    await layout.cleanup();
  }
}

test("with the flag off the description keeps the full report and no artifact is published", async () => {
  const run = await publish({ flag: false });
  expect(run.opened).toHaveLength(1);
  expect(run.opened[0]).toContain("**Closeout: accepted**");
  expect(run.opened[0]).toContain("<details>");
  expect(run.artifacts.requests).toEqual([]);
  expect(run.patches).toEqual([]);
  expect(run.text?.body).toBe(run.opened[0]!);
}, 60_000);

test("with the flag on the report moves to the artifact and the description links it", async () => {
  const run = await publish({ flag: true });
  expect(run.opened).toHaveLength(1);
  expect(run.opened[0]).toContain("<details>");
  expect(run.artifacts.artifacts).toHaveLength(1);
  const artifact = run.artifacts.artifacts[0]!;
  expect(artifact.name).toBe("Paws Closeout");
  expect(artifact.commitOid).toMatch(/^[0-9a-f]{40}$/);
  expect(artifact.body).toContain("<details>");
  expect(run.patches).toHaveLength(1);
  const body = run.patches[0]!.body;
  expect(body).toContain(
    " · [Closeout report](<https://github.com/pmdroid/paws-demo/pull/1/artifacts/Paws%20Closeout>)",
  );
  expect(body).not.toContain("<details>");
  expect(run.text?.body).toBe(body);
  expect(run.journal).toEqual([]);
}, 60_000);

test("with the flag on and a refused artifact the description keeps the full report", async () => {
  const run = await publish({ flag: true, answer: { status: 403, message: "Forbidden" } });
  expect(run.opened).toHaveLength(1);
  expect(run.artifacts.requests).toHaveLength(1);
  expect(run.patches).toEqual([]);
  expect(run.text?.body).toBe(run.opened[0]!);
  expect(run.text?.body).toContain("<details>");
  expect(run.journal).toHaveLength(1);
}, 60_000);

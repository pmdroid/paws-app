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
import {
  createFakeGitHub,
  createFakePullRequestArtifacts,
} from "../packages/plugin-github/src/github";
import { createFakeTracker } from "../src/linear";
import { attachPlain as attachOrchestrator } from "./scripted-intake";
import { githubClient, repoLayout, tickWithRestartsPg, writeOk } from "./e2e-harness";
import { fakeAgent, linearEvent, PRIVATE_KEY, reviewReporting } from "./loop-e2e-support";
import { workspaceAdmission } from "./fake-workspace";
import { tempStore } from "./pglite";
import { forGitHub } from "./github-repository";

async function publish(flag: boolean) {
  const layout = await repoLayout("paws-artifact-");
  const subIssues = [{ linearIssueId: "iss-2", identifier: "ENG-2", title: "Export rows" }];
  const parent = { linearIssueId: "parent", identifier: "ENG-1", title: "Add", description: null };
  const tracker = createFakeTracker([{ ...parent, subIssues }]);
  const github = createFakeGitHub();
  const artifacts = createFakePullRequestArtifacts();
  const patches: { body: string }[] = [];
  const opened: string[] = [];
  const journal: string[] = [];
  const { db, close } = await tempStore();
  if (flag)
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
    githubForRepository: forGitHub(() => ({
      appId: "1",
      installationId: "2",
      privateKeyPem: PRIVATE_KEY,
      client: {
        async request(request) {
          const answered = artifacts.respond(request);
          if (answered) return answered;
          if (request.method === "PATCH" && /\/pulls\/\d+$/.test(request.path))
            patches.push(request.body as { body: string });
          if (request.method === "POST" && request.path.endsWith("/pulls"))
            opened.push((request.body as { body: string }).body);
          return base.request(request);
        },
      },
    })),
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
      opened,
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
  const run = await publish(false);
  expect(run.opened[0]).toContain("**Closeout: accepted**");
  expect([run.artifacts.requests, run.patches, run.journal]).toEqual([[], [], []]);
  expect(run.text?.body).toBe(run.opened[0]!);
}, 60_000);

test("with the flag on the report moves to the artifact and the description links it", async () => {
  const run = await publish(true);
  expect(run.opened[0]).toContain("<details>");
  const [artifact] = run.artifacts.artifacts;
  expect([artifact?.name, artifact?.commitOid.length]).toEqual(["Paws Closeout", 40]);
  expect(artifact!.body).toContain("<details>");
  expect(run.patches).toHaveLength(1);
  const body = run.patches[0]!.body;
  expect(body).toContain(
    " · [Closeout report](<https://github.com/pmdroid/paws-demo/pull/1/artifacts/1>)",
  );
  expect(body).not.toContain("<details>");
  expect(run.text?.body).toBe(body);
  expect(run.journal).toEqual([]);
}, 60_000);

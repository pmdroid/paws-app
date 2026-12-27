import { generateKeyPairSync } from "node:crypto";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { expect, test } from "bun:test";
import type { FakeScript } from "../src/acp/testing/script";
import { createCloseoutGate } from "../src/closeout";
import { systemClock } from "../src/core";
import { JobLoop, OutboxDispatcher, listJobs, listWorkItems, type Db } from "../src/db";
import { createFakeGitHub } from "../packages/plugin-github/src/github";
import { createFakeTracker, type AcceptedLinearEvent } from "../src/linear";
import { attachPlain as attachOrchestrator } from "./scripted-intake";
import {
  githubClient,
  repoLayout,
  stateOfPg as stateOf,
  tickWithRestartsPg as tickWithRestarts,
  writeOk,
} from "./e2e-harness";
import { workspaceAdmission } from "./fake-workspace";
import { tempStore } from "./pglite";
import { forGitHub } from "./github-repository";

const fakeAgent = new URL("../src/acp/testing/fake-agent.ts", import.meta.url).pathname;
const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});
const PRIVATE_KEY = privateKey as string;

const invalidReviews: Array<{
  name: string;
  text: string;
  stopReason?: "refusal" | "cancelled" | "max_tokens" | "max_turn_requests";
}> = [
  { name: "failure prose", text: "I could not review this change." },
  { name: "empty reply", text: "" },
  { name: "malformed JSON", text: "[{]" },
  { name: "wrong JSON type", text: "{}" },
  { name: "invalid finding", text: '[{"severity":"P1"}]' },
  {
    name: "mixed findings",
    text: JSON.stringify([
      { severity: "P2", location: "file.ts", explanation: "Observed", evidence: "Diff" },
      {},
    ]),
  },
  {
    name: "empty finding field",
    text: JSON.stringify([
      { severity: "P1", location: "", explanation: "Observed", evidence: "Diff" },
    ]),
  },
  {
    name: "extra finding field",
    text: JSON.stringify([
      {
        severity: "P1",
        location: "file.ts",
        explanation: "Observed",
        evidence: "Diff",
        extra: true,
      },
    ]),
  },
  { name: "refusal", text: "[]", stopReason: "refusal" },
  { name: "cancellation", text: "[]", stopReason: "cancelled" },
  { name: "token limit", text: "[]", stopReason: "max_tokens" },
  { name: "turn limit", text: "[]", stopReason: "max_turn_requests" },
];

for (const review of invalidReviews) {
  test(`ACP review ${review.name} blocks publication and merge`, async () => {
    const layout = await repoLayout("paws-e2e-");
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
    const { db, close } = await tempStore();
    const jobs = new JobLoop(db, systemClock);
    const outbox = new OutboxDispatcher(db, systemClock);
    let reviews = 0;
    let launches = 0;
    const orchestrator = attachOrchestrator({
      store: db,
      admission: workspaceAdmission(db),
      jobs,
      outbox,
      pawsRoot: layout.pawsRoot,
      closeoutGate: (options) => createCloseoutGate({ ...options, reviewRetryDelaysMs: [0, 0, 0] }),
      home: layout.home,
      tracker,
      repositories: [{ owner: "pmdroid", repo: "paws-demo", remoteUrl: layout.bare }],
      githubForRepository: forGitHub(() => ({
        appId: "1",
        installationId: "2",
        privateKeyPem: PRIVATE_KEY,
        client: githubClient(layout.bare, github),
      })),
      launch(input) {
        launches += 1;
        const scriptPath = path.join(layout.root, `review-script-${launches}.json`);
        const script: FakeScript =
          input.purpose === "review"
            ? {
                steps: [
                  {
                    type: "update",
                    update: {
                      sessionUpdate: "agent_message_chunk",
                      content: { type: "text", text: review.text },
                    },
                  },
                  { type: "end", stopReason: review.stopReason ?? "end_turn" },
                ],
              }
            : { steps: [writeOk(input.worktree), { type: "end", stopReason: "end_turn" }] };
        if (input.purpose === "review") reviews += 1;
        writeFileSync(
          scriptPath,
          JSON.stringify({
            ...script,
            model: input.role === "reviewer" ? "test-codex-model" : "test-claude-model",
          }),
        );
        return {
          command: process.execPath,
          args: [fakeAgent, "", scriptPath],
          env: process.env,
        };
      },
    });
    try {
      await orchestrator.onLinearEvent(linearEvent("created", null, null, "parent"));
      for (let ticks = 0; ticks < 20; ticks += 1) {
        if ((await tickWithRestarts(jobs, orchestrator, db)) === null) break;
      }
      expect(reviews, await debug(layout, db)).toBeGreaterThan(0);
      expect(github.opened, await debug(layout, db)).toHaveLength(0);
      expect(github.merged, await debug(layout, db)).toHaveLength(0);
      expect(await stateOf(db, "ENG-2"), await debug(layout, db)).not.toBe("merged");
    } finally {
      await close();
      await layout.cleanup();
    }
  }, 30_000);
}

function linearEvent(
  action: "created" | "prompted",
  body: string | null,
  signal: string | null,
  issueId: string | null = null,
): AcceptedLinearEvent {
  return {
    dedupeKey: `${action}:${issueId ?? body ?? signal ?? "x"}`,
    deliveryId: null,
    source: "webhook",
    action,
    sessionId: "ses_1",
    issueId,
    activityId: action === "prompted" ? "act-1" : null,
    actorId: action === "prompted" ? "human-1" : null,
    body,
    signal,
    updatedAtMs: Date.now(),
    payload: "{}",
  };
}

async function debug(layout: { pawsRoot: string }, db: Db): Promise<string> {
  try {
    const jobs = (await listJobs(db)).map(
      (job) => `${job.queue}:${job.status}:${job.lastError ?? ""}`,
    );
    const items = (await listWorkItems(db))
      .sort((a, b) => a.position - b.position)
      .map((item) => ({ linear_identifier: item.linearIdentifier, state: item.state }));
    return JSON.stringify({ paws: layout.pawsRoot, items, jobs });
  } catch {
    return "db closed";
  }
}

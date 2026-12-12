import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { expect, test } from "bun:test";
import { runAgent, type RunAgentOptions, type RunAgentResult } from "../src/acp";
import { IDENTITY_REJECTION, systemClock } from "../src/core";
import { JobLoop, OutboxDispatcher, getWorkItem, listWorkItems, saveCheckpoint } from "../src/db";
import { createFakeTracker, type AcceptedLinearEvent } from "../src/linear";
import { attachOrchestrator } from "../src/loop";
import {
  cloneRunnerPg,
  emptyReview,
  repoLayout,
  stateOfPg,
  tickWithRestartsPg,
  writeOk,
} from "./e2e-harness";
import { workspaceAdmission } from "./fake-workspace";
import { tempStore } from "./pglite";

const fakeAgent = new URL("../src/acp/testing/fake-agent.ts", import.meta.url).pathname;

test("a run handed over after ask_team keeps its question and waits for the answer", async () => {
  const result = await handOver({ ask: "Include archived rows?" });
  expect(result.state, result.detail).toBe("awaiting_input");
  expect(result.questions, result.detail).toEqual(["Include archived rows?"]);
  expect(result.checkpoint, result.detail).toMatchObject({
    phase: "awaiting_input",
    wipCommit: result.wip,
  });
}, 90_000);

test("a run handed over without a question stays running with its WIP commit as checkpoint", async () => {
  const result = await handOver({});
  expect(result.state, result.detail).toBe("running");
  expect(result.questions, result.detail).toEqual([]);
  expect(result.checkpoint, result.detail).toMatchObject({ wipCommit: result.wip });
}, 90_000);

test("a handover that fails after the interrupt sends the item back to the agent on the same session", async () => {
  const result = await handOver({ failure: "snapshot" });
  expect(result.state, result.detail).toBe("running");
  expect(result.prompts.length, result.detail).toBe(2);
  expect(result.prompts[1], result.detail).toContain("the move failed after your turn was stopped");
}, 90_000);

test("a follow-up interruption with an error stop reason continues instead of failing", async () => {
  const result = await handOver({ followUpError: true });
  expect(result.state, result.detail).toBe("running");
  expect(result.prompts.length, result.detail).toBe(2);
  expect(result.prompts[1], result.detail).toContain("address any pending follow-up");
}, 90_000);

test("a candidate refused for a foreign Co-authored-by trailer goes back to the agent naming it", async () => {
  const result = await handOver({ attribution: 1 });
  expect(result.state, result.detail).toBe("running");
  expect(result.prompts.length, result.detail).toBe(2);
  expect(result.prompts[1], result.detail).toContain(
    "has unexpected Co-authored-by: Claude <noreply@anthropic.com>",
  );
}, 90_000);

test("a second attribution refusal of the same candidate fails the item with it", async () => {
  const result = await handOver({ attribution: 2 });
  expect(result.state, result.detail).toBe("failed");
  expect(result.prompts.length, result.detail).toBe(2);
  expect(result.detail).toContain("has unexpected Co-authored-by: Claude <noreply@anthropic.com>");
}, 90_000);

test("an older runner's identity rejection of the agent's own commit still fails the item", async () => {
  const result = await handOver({ identity: true });
  expect(result.state, result.detail).toBe("failed");
  expect(result.prompts.length, result.detail).toBe(1);
  expect(result.detail).toContain("every new commit must use the authorized App bot");
}, 90_000);

test("a run the runner can't bundle for missing objects goes back once to squash onto the base", async () => {
  const result = await handOver({ missing: 1 });
  expect(result.state, result.detail).toBe("running");
  expect(result.prompts.length, result.detail).toBe(2);
  expect(result.prompts[1], result.detail).toContain(
    `Squash your work into one commit on top of \`${result.base.slice(0, 7)}\` (\`git reset --soft ${result.base} && git commit\`)`,
  );
}, 90_000);

test("a second missing-objects failure fails the item naming the objects", async () => {
  const result = await handOver({ missing: 2 });
  expect(result.state, result.detail).toBe("failed");
  expect(result.prompts.length, result.detail).toBe(2);
  expect(result.detail).toContain(`needs objects this runner can't read: ${"b".repeat(40)}`);
}, 90_000);

/**
 * The remote runner hands the run over: it optionally asks, then Paws holds the WIP commit. With
 * `failure`, the first turn's handover fails after the interrupt instead.
 */
async function handOver(options: {
  ask?: string;
  attribution?: number;
  identity?: boolean;
  missing?: number;
  followUpError?: boolean;
  failure?: "commit" | "snapshot" | "publication";
}) {
  const layout = await repoLayout("paws-handover-loop-");
  const { db, close } = await tempStore();
  const tracker = createFakeTracker([
    {
      linearIssueId: "issue",
      identifier: "ENG-8",
      title: "Write ok.txt",
      description: null,
      subIssues: [],
    },
  ]);
  const jobs = new JobLoop(db, systemClock);
  const outbox = new OutboxDispatcher(db, systemClock);
  let wip = "";
  let base = "";
  let handed = false;
  let sequence = 0;
  const prompts: string[] = [];
  const repository = { owner: "pmdroid", repo: "paws-demo" };
  const orchestrator = attachOrchestrator({
    store: db,
    admission: workspaceAdmission(db),
    jobs,
    outbox,
    tracker,
    pawsRoot: layout.pawsRoot,
    home: layout.home,
    repositories: [{ ...repository, remoteUrl: layout.bare }],
    retryBaseMs: 10,
    remoteExecution: {
      agentForSession() {
        throw new Error("This fixture does not request a routing helper");
      },
      agentForItem() {
        return cloneRunnerPg(
          repository,
          async (input: RunAgentOptions): Promise<RunAgentResult> => {
            if (input.prepareOnly) return runAgent(input);
            prompts.push(input.prompt);
            const failing = options.failure !== undefined && prompts.length === 1;
            if (options.ask)
              await input.askTeam!.ask(
                { question: options.ask },
                {
                  itemId: input.itemId,
                  runId: input.runId,
                  role: input.role,
                  signal: input.signal!,
                },
              );
            // What the remote backend leaves after importing the runner's WIP commit.
            writeFileSync(
              path.join(input.worktreePath, "wip.txt"),
              `half done, turn ${prompts.length}\n`,
            );
            const git = (args: string[]) =>
              execFileSync("git", ["-C", input.worktreePath, ...args], {
                encoding: "utf8",
                env: {
                  ...process.env,
                  GIT_AUTHOR_NAME: "Paws",
                  GIT_AUTHOR_EMAIL: "paws@localhost",
                  GIT_COMMITTER_NAME: "Paws",
                  GIT_COMMITTER_EMAIL: "paws@localhost",
                },
              }).trim();
            git(["add", "-A"]);
            git(["commit", "-q", "-m", "Save work in progress"]);
            wip = git(["rev-parse", "HEAD"]);
            base = options.missing && base ? base : git(["rev-parse", "HEAD~1"]);
            await saveCheckpoint(db, (await listWorkItems(db))[0]!.id, {
              phase: "running",
              baseSha: base,
              wipCommit: wip,
            });
            if (options.attribution && prompts.length <= options.attribution) {
              handed = prompts.length === options.attribution && options.attribution > 1;
              return {
                role: input.role,
                stopReason: "error",
                errorMessage: `Run failed during push: Commit attribution rejected. Candidate attribution rejected: Co-authored-by trailers must match the consenting identities in the run policy. Commit ${wip.slice(0, 12)} has unexpected Co-authored-by: Claude <noreply@anthropic.com>; expected no Co-authored-by trailers. No candidate was rewritten.`,
                cancelled: false,
                timedOut: false,
                authRequired: false,
                agentExited: true,
              };
            }
            if (options.missing && prompts.length <= options.missing) {
              handed = prompts.length === options.missing && options.missing > 1;
              return {
                role: input.role,
                stopReason: "error",
                errorMessage: "Run failed during push: the runner could not fetch missing objects.",
                missingObjects: { commit: wip, objects: ["b".repeat(40)] },
                cancelled: false,
                timedOut: false,
                authRequired: false,
                agentExited: true,
              };
            }
            if (options.identity) {
              handed = true;
              return {
                role: input.role,
                stopReason: "error",
                errorMessage: `Run failed during agent: Commit attribution rejected. ${IDENTITY_REJECTION} Rejected commit=${wip.slice(0, 12)} author=Paws <paws@localhost> committer=Paws <paws@localhost> failed=author,committer. Repair metadata before verification; no candidate was rewritten.`,
                cancelled: false,
                timedOut: false,
                authRequired: false,
                agentExited: true,
              };
            }
            if (options.followUpError && prompts.length === 1)
              return {
                role: input.role,
                stopReason: "error",
                errorMessage: "Error.",
                interrupted: true,
                cancelled: false,
                timedOut: false,
                authRequired: false,
                agentExited: true,
              };
            handed = !failing;
            return {
              role: input.role,
              stopReason: "cancelled",
              cancelled: false,
              ...(failing ? { handoverFailure: options.failure } : { handedOver: true }),
              timedOut: false,
              authRequired: false,
              agentExited: true,
              sessionId: "claude-session",
            };
          },
          db,
        );
      },
    },
    launch(input) {
      sequence += 1;
      const script = path.join(layout.root, `handover-${sequence}.json`);
      writeFileSync(
        script,
        JSON.stringify({
          model: input.role === "reviewer" ? "test-codex-model" : "test-claude-model",
          steps:
            input.purpose === "review"
              ? emptyReview().steps
              : [writeOk(input.worktree), { type: "end", stopReason: "end_turn" }],
        }),
      );
      return { command: process.execPath, args: [fakeAgent, "", script], env: process.env };
    },
  });
  try {
    await orchestrator.onLinearEvent(createdEvent());
    const deadline = Date.now() + 60_000;
    const started = () => handed;
    while (Date.now() < deadline && !started()) {
      const job = await tickWithRestartsPg(jobs, orchestrator, db);
      // The follow-up after a failed handover waits for admission like any resumed turn.
      await orchestrator.reconcileExecution();
      await jobs.tick(["run.resume"]);
      if (job === null) {
        await outbox.tick();
        await Bun.sleep(20);
      }
    }
    // Let the turn that handed over settle and its outbox rows post.
    for (let index = 0; index < 50; index++) {
      const job = await tickWithRestartsPg(jobs, orchestrator, db);
      await outbox.tick();
      await outbox.idle();
      if (job === null) await Bun.sleep(10);
    }
    const item = (await listWorkItems(db))[0]!;
    return {
      wip,
      base,
      prompts,
      state: await stateOfPg(db, "ENG-8"),
      checkpoint: (await getWorkItem(db, item.id))?.checkpoint,
      questions: tracker.questions.map((question) => question.body),
      detail: JSON.stringify({
        items: (await listWorkItems(db)).map((row) => ({
          linear_identifier: row.linearIdentifier,
          state: row.state,
        })),
        progress: tracker.progress.map((update) => `${update.kind}: ${update.body}`),
      }),
    };
  } finally {
    await orchestrator.shutdown().catch(() => undefined);
    await close();
    await layout.cleanup();
  }
}

function createdEvent(): AcceptedLinearEvent {
  return {
    dedupeKey: "created:issue",
    deliveryId: null,
    source: "webhook",
    action: "created",
    sessionId: "ses_1",
    issueId: "issue",
    activityId: null,
    actorId: null,
    body: null,
    signal: null,
    updatedAtMs: Date.now(),
    payload: "{}",
  };
}

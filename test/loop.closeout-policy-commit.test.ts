import { useFixtureSettings } from "./fixture-agent-defaults";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, setDefaultTimeout, test } from "bun:test";
import { runAgent, type RunAgentOptions, type RunAgentResult } from "../src/acp";
import { checkoutPolicyFiles, createCloseoutSession } from "../src/closeout-spec";
import { JOB_KIND, systemClock } from "../src/core";
import {
  enqueueJob,
  JobLoop,
  listOpenQuestions,
  listRuns,
  listWorkItems,
  OutboxDispatcher,
} from "../src/db";
import { createFakeTracker, type AcceptedLinearEvent } from "../src/linear";
import { itemPathId } from "../src/loop";
import { attachPlain as attachOrchestrator } from "./scripted-intake";
import * as h from "./e2e-harness";
import { workspaceAdmission } from "./fake-workspace";
import { runnerCheckout } from "./helpers";
import { tempStore } from "./pglite";
import { withoutForeignKeys } from "./pglite-fixtures";

const fakeAgent = new URL("../src/acp/testing/fake-agent.ts", import.meta.url).pathname;
const issue = { linearIssueId: "issue", identifier: "ENG-9", title: "Ok", subIssues: [] };
const created = { dedupeKey: "c", action: "created", sessionId: "ses_1", issueId: "issue" };
setDefaultTimeout(120_000);

async function checksRun(input: RunAgentOptions): Promise<RunAgentResult> {
  const policyCommit = input.mainSha;
  if (policyCommit === undefined) throw new Error("checks run without mainSha");
  const session = createCloseoutSession(input.worktreePath, {
    policy: () => checkoutPolicyFiles(input.worktreePath, policyCommit),
  });
  const closeoutReport = await session.runRemaining();
  const ended = { stopReason: "end_turn", cancelled: false, timedOut: false } as const;
  return { role: input.role, ...ended, authRequired: false, agentExited: true, closeoutReport };
}

async function addMainCheck(seed: string): Promise<void> {
  const file = path.join(seed, ".agents", "closeout.yaml");
  const check = `  - id: pr-title\n    kind: command\n    gate: beforePR\n    exec: ["false"]\n    timeoutSeconds: 60\n`;
  writeFileSync(
    file,
    readFileSync(file, "utf8").replace("  - id: adversarial-review", `${check}$&`),
  );
  await Bun.$`git -C ${seed} commit -qam "Require pr-title"`.quiet();
  await Bun.$`git -C ${seed} push -q origin HEAD:main`.quiet();
}

test("a check main adds after the branch base passes on the runner's policy, in turn and on reverify", async () => {
  const layout = await h.repoLayout("paws-policy-commit-");
  const settings = useFixtureSettings(
    layout.pawsRoot,
    `[agents.defaults.implementer]\nagent = "claude"\nmodel = "test-claude-model"\n[agents.defaults.reviewer]\nagent = "codex"\nmodel = "test-codex-model"\n`,
  );
  const { db, close } = await tempStore();
  await withoutForeignKeys(db);
  const clock = { now: () => Date.now(), mono: () => systemClock.mono() };
  const [jobs, outbox] = [new JobLoop(db, clock), new OutboxDispatcher(db, clock)];
  const repository = { owner: "pmdroid", repo: "paws-demo" };
  const policyCommits: (string | undefined)[] = [];
  let reviews = 0;
  let mainMoved = false;
  const runner = h.cloneRunnerPg(
    repository,
    async (input) => {
      if (input.prepareOnly) return runAgent(input);
      if (input.role === "reviewer") reviews += 1;
      if (input.role === "implementer" && input.checkpoint === false) {
        policyCommits.push(input.mainSha);
        return checksRun(input);
      }
      if (input.role === "implementer" && !mainMoved) {
        mainMoved = true;
        await addMainCheck(path.join(layout.root, "seed"));
      }
      return runAgent(input);
    },
    db,
  );
  const orchestrator = attachOrchestrator({
    ...{ store: db, admission: workspaceAdmission(db), jobs, outbox, retryBaseMs: 10 },
    ...{ tracker: createFakeTracker([{ ...issue, description: null }]) },
    ...{ pawsRoot: layout.pawsRoot, home: layout.home, placementPollMs: 1, clock },
    repositories: [{ ...repository, remoteUrl: layout.bare }],
    remoteExecution: { agentForSession: () => runAgent, agentForItem: () => runner },
    launch(input) {
      const script = path.join(layout.root, `${crypto.randomUUID()}.json`);
      const work = [h.writeOk(runnerCheckout(layout.pawsRoot, input.itemId)), { type: "end" }];
      const steps = input.purpose === "review" ? h.emptyReview().steps : work;
      const model = input.role === "reviewer" ? "test-codex-model" : "test-claude-model";
      writeFileSync(script, JSON.stringify({ model, models: [model], steps }));
      return { command: process.execPath, args: [fakeAgent, "", script], env: process.env };
    },
  });
  try {
    const state = async () => (await listWorkItems(db))[0]!;
    const verdict = async () =>
      Bun.file(
        path.join(layout.pawsRoot, "runs", itemPathId(await state()), "closeout-verdict.json"),
      ).json();
    await orchestrator.onLinearEvent({ ...created, payload: "{}" } as AcceptedLinearEvent);
    const settled = async () => {
      const item = await state();
      return item !== undefined && (reviews > 0 || item.state === "awaiting_input");
    };
    for (const end = Date.now() + 60_000; Date.now() < end && !(await settled());)
      if ((await h.tickWithRestartsPg(jobs, orchestrator, db)) === null) await outbox.tick();
    while ((await state()).state === "verifying") await jobs.tick();

    expect(mainMoved).toBe(true);
    expect(await listOpenQuestions(db)).toEqual([]);
    expect(await verdict()).toMatchObject({ outcome: "accepted" });
    const base = policyCommits[0];
    expect(base).toBeDefined();
    expect((await verdict()).summary).not.toContain("pr-title");

    const item = await state();
    const rechecks = async () =>
      (await listRuns(db, item.id)).filter((run) => run.kind === "recheck").length;
    const before = await rechecks();
    await enqueueJob(db, {
      queue: JOB_KIND.reverify,
      payload: { itemId: item.id },
      now: Date.now(),
    });
    while ((await jobs.tick([JOB_KIND.reverify])) !== null);
    expect(await rechecks()).toBe(before + 1);
    expect(policyCommits.at(-1)).toBe(base);
    expect(await listOpenQuestions(db)).toEqual([]);
    expect(await verdict()).toMatchObject({ outcome: "accepted" });
  } finally {
    await orchestrator.shutdown().catch(() => undefined);
    settings.release();
    await close();
    await layout.cleanup();
  }
});

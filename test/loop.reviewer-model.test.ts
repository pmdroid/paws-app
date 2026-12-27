import { useFixtureSettings } from "./fixture-agent-defaults";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { expect, setDefaultTimeout, test } from "bun:test";
import { runAgent, type RunAgentOptions, type RunAgentResult } from "../src/acp";
import { createCloseoutSession, workspacePolicyFiles } from "../src/closeout-spec";
import { systemClock } from "../src/core";
import { claimSettingSteps, JobLoop, listWorkItems, OutboxDispatcher, postgresDb } from "../src/db";
import { createFakeTracker, type AcceptedLinearEvent } from "../src/linear";
import { attachPlain as attachOrchestrator } from "./scripted-intake";
import { questionEffects } from "../src/loop/question-effects";
import { answerSteps } from "../src/questions";
import * as h from "./e2e-harness";
import { workspaceAdmission } from "./fake-workspace";
import { runnerCheckout } from "./helpers";
import { tempStore } from "./pglite";
import { withoutForeignKeys } from "./pglite-fixtures";

const fakeAgent = new URL("../src/acp/testing/fake-agent.ts", import.meta.url).pathname;
const issue = { linearIssueId: "issue", identifier: "ENG-9", title: "Ok", subIssues: [] };
const created = { dedupeKey: "c", action: "created", sessionId: "ses_1", issueId: "issue" };
const owner = { ownerUserId: "owner", userId: "owner", createdAt: 0, updatedAt: 0, checkedAt: 0 };
const box = { runnerId: "box", agent: "codex", model: "", startedAt: 1, endedAt: 2 };
const implemented = { role: "implementer", purpose: "work", outcome: "success" };
const catalog = { models: [{ id: "implemented" }, { id: "gpt-other" }, { id: "default" }] };

async function checksRun(input: RunAgentOptions): Promise<RunAgentResult> {
  const session = createCloseoutSession(input.worktreePath, {
    policy: async () => workspacePolicyFiles(input.worktreePath),
  });
  for (const id of (JSON.parse(await session.report()) as { pending: string[] }).pending)
    await session.run(id);
  const closeoutReport = await session.report({ probes: true });
  const ended = { stopReason: "end_turn", cancelled: false, timedOut: false } as const;
  return { role: input.role, ...ended, authRequired: false, agentExited: true, closeoutReport };
}

setDefaultTimeout(120_000);
type Case = { reviewer?: string; fallback?: string; unsupported?: string; removed?: true };
const cases: [string, Case][] = [
  ["an equal reviewer model asks", { reviewer: "implemented" }],
  [
    "an equal fallback model still places the primary reviewer",
    { reviewer: "gpt-other", fallback: "implemented" },
  ],
  ["reverify asks again", { reviewer: "implemented", unsupported: "gpt-other" }],
  ["a different reviewer model places", { reviewer: "gpt-other" }],
  ["an unset reviewer model places", {}],
  ["a reviewer removed during the work asks and names it", { removed: true }],
];

for (const [name, setup] of cases)
  test(name, async () => {
    const layout = await h.repoLayout("paws-reviewer-model-");
    const settings = useFixtureSettings(
      layout.pawsRoot,
      [
        `[agents.defaults.implementer]\nagent = "claude"\nmodel = "test-claude-model"`,
        `[agents.defaults.reviewer]\nagent = "codex"${setup.reviewer ? `\nmodel = "${setup.reviewer}"` : ""}`,
      ].join("\n") + "\n",
      setup.fallback
        ? {
            PAWS_DEFAULT_REVIEWER_FALLBACK_AGENT: "claude",
            PAWS_DEFAULT_REVIEWER_FALLBACK_MODEL: setup.fallback,
          }
        : {},
    );
    const { db: stored, close } = await tempStore();
    let installed = ["claude", "codex"];
    const agent = (id: string) => ({ id, label: id, version: "1.0.0", program: undefined });
    const db = setup.removed
      ? postgresDb(stored.orm, undefined, undefined, undefined, () => installed.map(agent))
      : stored;
    await withoutForeignKeys(db);
    const tracker = createFakeTracker([{ ...issue, description: null }]);
    const [jobs, outbox] = [new JobLoop(db, systemClock), new OutboxDispatcher(db, systemClock)];
    const repository = { owner: "pmdroid", repo: "paws-demo" };
    const reviewed: (string | null | undefined)[] = [];
    const runner = h.cloneRunnerPg(
      repository,
      async (input) => {
        if (input.role === "reviewer" && !input.prepareOnly) reviewed.push(input.profile?.model);
        if (input.role === "implementer" && !input.prepareOnly) installed = ["claude"];
        const checks = input.role === "implementer" && input.checkpoint === false;
        return checks && !input.prepareOnly ? checksRun(input) : runAgent(input);
      },
      db,
    );
    const orchestrator = attachOrchestrator({
      ...{ store: db, admission: workspaceAdmission(db), jobs, outbox, tracker, retryBaseMs: 10 },
      ...{ pawsRoot: layout.pawsRoot, home: layout.home, placementPollMs: 1 },
      repositories: [{ ...repository, remoteUrl: layout.bare }],
      remoteExecution: { agentForSession: () => runAgent, agentForItem: () => runner },
      launch(input) {
        const script = path.join(layout.root, `${crypto.randomUUID()}.json`);
        const work = [h.writeOk(runnerCheckout(layout.pawsRoot, input.itemId)), { type: "end" }];
        const steps = input.purpose === "review" ? h.emptyReview().steps : work;
        const model = input.role === "reviewer" ? "test-codex-model" : "test-claude-model";
        const models = [model, "gpt-other", "implemented"];
        writeFileSync(script, JSON.stringify({ model, models, steps }));
        return { command: process.execPath, args: [fakeAgent, "", script], env: process.env };
      },
    });
    const state = () => h.stateOfPg(db, "ENG-9");
    const until = async (done: () => Promise<boolean>) => {
      for (const end = Date.now() + 60_000; Date.now() < end && !(await done());)
        if ((await h.tickWithRestartsPg(jobs, orchestrator, db)) === null) await outbox.tick();
      for (let index = 0; index < 20; index++) await outbox.tick().then(() => outbox.idle());
    };
    try {
      await orchestrator.onLinearEvent({ ...created, payload: "{}" } as AcceptedLinearEvent);
      await db.run(function* (q) {
        const one = (table: typeof q.t.workspace | typeof q.t.workItem) =>
          q.one(q.orm.select({ id: table.id }).from(table));
        const [workspace, item] = [yield* one(q.t.workspace), yield* one(q.t.workItem)];
        const profile = { agent: "claude", model: "test-claude-model" };
        yield* claimSettingSteps(
          q,
          `workspace-implementer:${workspace!.id}`,
          JSON.stringify({ version: 1, profile }),
          Date.now(),
        );
        const ids = { workspaceId: workspace!.id, itemId: item!.id, quotaScope: "unknown" };
        const b = { ...ids, ...owner, ...box, ...implemented, resolvedModel: "implemented" };
        const insert = (table: unknown, values: object) =>
          q.exec(q.orm.insert(table as never).values({ ...b, ...values } as never));
        yield* insert(q.t.runner, { id: "box", name: "box", status: "active" });
        yield* insert(q.t.workspaceMember, { role: "member", source: "linear", active: 1 });
        yield* insert(q.t.runnerAgentPolicy, { resolvedModel: "gpt-other" });
        yield* insert(q.t.agentAccount, { id: "acct", label: "a" });
        yield* insert(q.t.agentAccountBinding, { id: "b", accountId: "acct" });
        yield* insert(q.t.agentModelCatalog, { resultJson: catalog });
        yield* insert(q.t.runnerExecutionUsage, { commandId: "c" });
        if (setup.unsupported)
          yield* insert(q.t.agentAccountHealth, {
            ...{ kind: "model", scope: "binding", scopeId: "b", model: setup.unsupported },
            ...{ state: "unsupported_model", source: "result", sourceId: "s", observedAt: 1 },
          });
      });
      if (setup.removed) {
        await until(async () => ["awaiting_input", "failed"].includes((await state()) ?? ""));
        expect([await state(), reviewed]).toEqual(["awaiting_input", []]);
        expect(tracker.questions.map(({ body }) => body).join()).toContain(
          "the reviewer is set to Codex",
        );
        return;
      }
      if (setup.reviewer !== "implemented") {
        await until(async () => reviewed.length > 0 || (await state()) === "failed");
        expect([reviewed.length, tracker.questions]).toEqual([1, []]);
        if (setup.reviewer) expect(reviewed).toEqual([setup.reviewer]);
        return;
      }
      await until(async () => ["awaiting_input", "failed"].includes((await state()) ?? ""));
      expect([await state(), reviewed]).toEqual(["awaiting_input", []]);
      expect(tracker.questions[0]!.body).toStartWith("ENG-9 was implemented with implemented");
      const answer = setup.unsupported ? "Retry" : "codex gpt-other";
      expect(tracker.questions[0]!.options).toEqual([answer, "Stop"]);
      const firstRun = (await listWorkItems(db))[0]?.currentRunId;
      const reply = { sessionId: "ses_1", deliveryId: "r", body: answer.toUpperCase() };
      const effects = questionEffects(db, { now: Date.now() });
      await db.transaction((q) =>
        answerSteps(q, { ...reply, answeredBy: "pascal", now: Date.now() }, effects),
      );
      if (setup.unsupported) {
        await until(async () => tracker.questions.length > 1 || (await state()) === "failed");
        expect([reviewed, tracker.questions.length]).toEqual([[], 2]);
        expect(await state()).toBe("awaiting_input");
        expect((await listWorkItems(db))[0]?.currentRunId).toBe(firstRun);
        return;
      }
      await until(async () => (await state()) !== "verifying");
      expect([reviewed, tracker.questions.length]).toEqual([["gpt-other"], 1]);
      expect(await state()).not.toBeOneOf(["failed", "awaiting_input"]);
    } finally {
      await orchestrator.shutdown().catch(() => undefined);
      settings.release();
      await close();
      await layout.cleanup();
    }
  });

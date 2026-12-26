import { join } from "node:path";
import { runAgent, type RunAgentOptions } from "../../src/acp";
import { evidencePath } from "../../src/closeout";
import { reviewRecordsSince } from "../../src/closeout-spec";
import { getRun, lastSuccessfulImplementationSteps, listWorkItems, syncSteps } from "../../src/db";
import { readMirrorRepositoryConfig } from "../../src/repository-config";
import { runWithFailover, UsageLimitPause } from "../../src/runner-backend/failover";
import { itemPathId } from "../../src/loop/sources";
import { cloneRunnerPg } from "../e2e-harness";
import { runnerCheckout } from "../helpers";
import { seed } from "../pglite-fixtures";
import { workspaceWithRunners } from "../runner-slot-fixture";
import { ACME, ACME_B, type Proof } from "./harness";

const opus = "claude-opus-5-5";
const sol = "gpt-6.2-sol";
const reviews: { item: string; profile: RunAgentOptions["profile"]; fallback?: true }[] = [];
let runnerId: string;
let ownerUserId: string;

export default {
  covers: ["src/config/agents.ts", "src/loop/orchestrator.ts", "src/runner-backend/failover.ts"],
  summary:
    "Closeout uses Codex when available and accepts an Opus fallback after Codex reaches its quota.",
  secondIssue: true,
  config: `[agents.defaults.implementer]
agent = "claude"
model = "${opus}"
[agents.defaults.reviewer]
agent = "codex"
model = "${sol}"
`,
  policy: `specVersion: "0.1"
items:
  - id: independent-review
    kind: review
    gate: beforePR
    skill: .agents/skills/acme-review/SKILL.md
    failOn: P1
    independence:
      differentSession: true
      differentModel: true
`,
  files: {
    ".agents/paws.yaml":
      "version: 1\nagents:\n  reviewer_fallback: { agent: claude, model: opus }\n",
    ".agents/skills/acme-review/SKILL.md":
      "---\nname: acme-review\ndescription: Acme review\n---\nReview the change.",
  },
  readRepositoryConfig: (mirror) => readMirrorRepositoryConfig(mirror),
  modelCatalogs: () =>
    syncSteps(() => [
      { agent: "claude", models: [{ id: opus }] },
      { agent: "codex", models: [{ id: sol }] },
    ]),
  agent(input) {
    if (input.purpose !== "implement") return [];
    const tree = runnerCheckout(process.env.PAWS_HOME!, input.itemId);
    const file = input.itemId.startsWith(ACME_B.identifier) ? "empty.txt" : "widgets.txt";
    return [
      { type: "fs_write", path: join(tree, file), content: input.itemId + "\n" },
      { type: "terminal", command: "git", args: ["add", file], cwd: tree },
      {
        type: "terminal",
        command: "git",
        args: ["commit", "-m", "Update shelf report"],
        cwd: tree,
      },
    ];
  },
  remoteExecution: (db) => ({
    agentForSession: () => runAgent,
    agentForItem: () =>
      cloneRunnerPg(
        { owner: "acme", repo: "widgets" },
        async (options) => {
          if (options.role === "reviewer")
            return runWithFailover(
              options,
              async (input) => {
                const { itemId, profile, reviewFallback } = input;
                if (itemId.startsWith(ACME_B.identifier) && profile?.agent === "codex")
                  throw new UsageLimitPause("codex", Date.now() + 60_000, null, runnerId);
                if (!input.prepareOnly) {
                  reviews.push({ item: itemId, profile, fallback: reviewFallback });
                  await input.onEvent?.({
                    type: "session_update",
                    sessionId: input.runId,
                    update: {
                      sessionUpdate: "agent_message_chunk",
                      content: { type: "text", text: "[]" },
                    },
                  });
                }
                return {
                  role: "reviewer",
                  stopReason: "end_turn",
                  authRequired: false,
                  agentExited: true,
                  cancelled: false,
                  timedOut: false,
                  identity: {
                    provider: profile?.agent === "claude" ? "anthropic" : "openai",
                    model: profile?.model ?? "unknown",
                    session: input.runId,
                    ...(reviewFallback ? { fallback: reviewFallback } : {}),
                  },
                };
              },
              async () => {},
            );
          const result = await runAgent(options);
          if (!options.prepareOnly && options.checkpoint !== false && result.identity) {
            const run = (await getRun(db, options.runId))!;
            await seed(db, (q) =>
              q.orm.insert(q.t.runnerExecutionUsage).values({
                commandId: run.id,
                runId: run.id,
                itemId: run.itemId,
                runnerId,
                ownerUserId,
                agent: "claude",
                role: "implementer",
                purpose: "work",
                startedAt: Date.now(),
                endedAt: Date.now(),
                outcome: "success",
                resolvedModel: result.identity!.model,
              }),
            );
          }
          return result;
        },
        db,
      ),
  }),
  async run(proof) {
    const { pair, userId } = await workspaceWithRunners(proof.store, ACME.repository);
    ownerUserId = userId;
    runnerId = await pair("review-runner", 2, null);
    for (const [issue, agent, model, fallback] of [
      [ACME, "codex", sol, undefined],
      [ACME_B, "claude", opus, true],
    ] as const) {
      await proof.delegate(issue);
      await proof.waitFor("Closeout completes or asks", async () =>
        ["merged", "manual", "failed", "awaiting_input"].includes(
          (await proof.itemState(issue)) ?? "",
        ),
      );
      const workItem = (await listWorkItems(proof.store)).find(
        ({ linearIssueId }) => linearIssueId === issue.issueId,
      )!;
      const taskId = itemPathId(workItem);
      const selected = reviews.filter(({ item }) => item === taskId);
      const implementation = await proof.store.run((q) =>
        lastSuccessfulImplementationSteps(q, workItem.id),
      );
      const records = await reviewRecordsSince(evidencePath(taskId, process.env.PAWS_HOME!), []);
      const questions = proof.linear.questions.filter(
        ({ sessionId }) => sessionId === issue.sessionId,
      );
      proof.expect(
        `${issue.identifier} merges with ${agent} review evidence and no Linear question`,
        (await proof.itemState(issue)) === "merged" &&
          implementation?.model === opus &&
          Bun.deepEquals(selected, [{ item: taskId, profile: { agent, model }, fallback }]) &&
          records.some(
            ({ producer }) => producer.model === model && producer.fallback === fallback,
          ) &&
          questions.length === 0,
        { state: await proof.itemState(issue), implementation, selected, records, questions },
      );
    }
    const files = await proof.originMainFiles();
    proof.expect(
      "both reports reach main",
      files.includes("widgets.txt") && files.includes("empty.txt"),
      files,
    );
  },
} satisfies Proof;

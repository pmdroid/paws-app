import { eq } from "drizzle-orm";
import { pawsPaths } from "../../src/config";
import { writeAgentCredentialSteps } from "../../src/credentials";
import {
  bindAgentAccountSteps,
  createAgentAccountSteps,
  getRunProfileSteps,
  getTaskMode,
  saveProviderUsageSteps,
} from "../../src/db";
import { bindingReadinessSteps, createRunnerPlacement } from "../../src/runner-placement";
import { workspaceWithRunners, REPOSITORY, NOW } from "../runner-slot-fixture";
import { seed, seedCredential } from "../pglite-fixtures";
import type { Proof } from "./harness";

const UNDERSTOOD = "Count the widgets on each shelf into widgets.txt.";
const classifierText = (text: string) => ({
  sessionUpdate: "agent_message_chunk",
  content: { type: "text", text },
});

export default {
  covers: [
    "src/credentials/**",
    "src/acp/model.ts",
    "src/loop/task-classifier.ts",
    "src/db/agent-account-health.ts",
    "src/db/account-provider-usage.ts",
  ],
  summary:
    "After a usage limit, the admin saves a new Claude credential: the account is eligible at once, a late limit from the old credential is ignored, the Sonnet default resolves to a concrete model, and the Fast implementer's next item is classified and reaches its first turn.",
  linearTaskModes: true,
  config: `[agents.defaults.implementer]\nagent = "claude"\nfast = true\n`,
  policy: `specVersion: "0.1"
retry:
  maxFailedAttemptsPerItem: 3
  scope: task
items:
  - id: independent-review
    kind: review
    gate: beforePR
    skill: .agents/skills/acme-review/SKILL.md
    failOn: P1
`,
  files: {
    ".agents/skills/acme-review/SKILL.md":
      "---\nname: acme-review\ndescription: Acme review\n---\nReview the change.",
  },
  agentOptions: (input) =>
    input.profile?.agent === "claude"
      ? {
          model: "default",
          modelOptions: [
            { value: "default", name: "Default (recommended)", description: "Sonnet" },
            { value: "sonnet", name: "Sonnet 5.5" },
            { value: "opus", name: "Opus 5.5" },
          ],
          fast: "boolean",
        }
      : {},
  agent: (input) =>
    input.purpose === "classify"
      ? [
          {
            type: "update",
            update: classifierText(`> ${JSON.stringify({ mode: "code", understood: UNDERSTOOD })}`),
            fastUpdate: classifierText("> Counting the widgets now."),
          },
        ]
      : [],
  async run(proof) {
    const db = proof.store;
    const { pair, workspace, userId } = await workspaceWithRunners(db);
    const runnerId = await pair("rotation-runner", 1, [REPOSITORY]);
    await seed(db, (q) => q.orm.update(q.t.agentAccount).set({ enabled: 0 }));
    const account = await db.transaction((q) =>
      createAgentAccountSteps(q, {
        ownerUserId: userId,
        workspaceId: workspace.id,
        agent: "claude",
        label: "Rotated",
        now: NOW,
      }),
    );
    await seedCredential(db, account.id, "claude", NOW);
    const binding = await db.transaction((q) =>
      bindAgentAccountSteps(q, {
        userId,
        workspaceId: workspace.id,
        accountId: account.id,
        runnerId,
        now: NOW,
      }),
    );
    const placement = createRunnerPlacement({ store: db, now: () => NOW });
    const turn = async (commandId: string, startedAt: number) =>
      seed(
        db,
        (q) =>
          q.orm.insert(q.t.runnerExecutionUsage).values({
            commandId,
            runnerId,
            ownerUserId: userId,
            agent: "claude",
            role: "implementer",
            purpose: "work",
            startedAt,
          }),
        (q) =>
          q.orm.insert(q.t.runnerCommandAccount).values({
            commandId,
            workspaceId: workspace.id,
            runnerId,
            agent: "claude",
            accountId: account.id,
            bindingId: binding.id,
            named: 1,
            recordedAt: startedAt,
          }),
        (q) =>
          q.orm.insert(q.t.runnerCommand).values({
            id: commandId,
            runnerId,
            kind: "probe",
            envelope: "{}",
            expiresAt: startedAt + 3_600_000,
          }),
      );
    const limited = (commandId: string, finishedAt: number) =>
      db.transaction((q) =>
        placement.finishedSteps(q, {
          commandId,
          runnerId,
          profile: { agent: "claude" },
          result: {
            executionId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
            commandId,
            role: "implementer",
            stopReason: "end_turn",
            timedOut: false,
            cancelled: false,
            authRequired: false,
            agentExited: true,
            errorMessage: "insufficient_quota",
          },
          finishedAt,
        }),
      );
    const ready = async (now: number) => {
      await seed(db, (q) =>
        q.orm.update(q.t.runner).set({ lastSeenAt: now }).where(eq(q.t.runner.id, runnerId)),
      );
      return db.run((q) => bindingReadinessSteps(q, { bindingId: binding.id, now }));
    };
    await turn("turn-spent", NOW);
    await turn("turn-late", NOW + 5);
    await limited("turn-spent", NOW + 10);
    const spent = await ready(NOW + 11);
    proof.expect(
      "the usage limit pauses the old credential",
      !spent.ready && spent.reason === "exhausted",
      spent,
    );
    await db.transaction((q) =>
      writeAgentCredentialSteps(q, pawsPaths(process.env.PAWS_HOME!).secretsDir, {
        accountId: account.id,
        runnerId: null,
        version: 2,
        blob: "[]",
        now: NOW + 20,
        replaced: true,
      }),
    );
    const saved = await ready(NOW + 21);
    proof.expect("the account is eligible right after the credential save", saved.ready, saved);
    await limited("turn-late", NOW + 30);
    const late = await ready(NOW + 31);
    proof.expect(
      "a usage limit from a turn started on the old credential leaves the account eligible",
      late.ready,
      late,
    );
    await db.transaction((q) =>
      saveProviderUsageSteps(
        q,
        account,
        [{ window: "5-hour", usedPercent: 3, resetsAt: NOW + 18_000_000 }],
        NOW + 40,
      ),
    );
    const fresh = await ready(NOW + 41);
    proof.expect(
      "the new credential's usage reading clears the exhaustion",
      fresh.ready && !fresh.revalidating,
      fresh,
    );
    await proof.delegate();
    await proof.waitFor("the first turn starts", () =>
      proof.launches.some((launch) => launch.purpose === "implement"),
    );
    const purposes = proof.launches.map((launch) => launch.purpose);
    proof.expect(
      "the classifier answers once with Fast off",
      purposes.filter((purpose) => purpose === "classify").length === 1 &&
        proof.launches.find((launch) => launch.purpose === "classify")?.profile?.fast === false,
      proof.launches.map(({ purpose, profile }) => ({ purpose, profile })),
    );
    const itemId = (await db.run((q) => q.all(q.orm.select().from(q.t.workItem))))[0]?.id;
    proof.expect(
      "the item is classified as code with the classifier's understanding",
      (itemId ? await getTaskMode(db, itemId) : null) === "code" &&
        proof.linear.progress.some((entry) => entry.body.includes(UNDERSTOOD)),
      { mode: itemId && (await getTaskMode(db, itemId)), activities: proof.linear.progress },
    );
    const runId = await proof.itemRunId();
    const profile = runId
      ? ((await db.run((q) => getRunProfileSteps(q, runId))) as {
          profiles: { implementer: { model: string | null; fast?: boolean } };
        } | null)
      : null;
    proof.expect(
      "preparation records the concrete Sonnet model for the Fast implementer",
      profile?.profiles.implementer.model === "sonnet" &&
        profile.profiles.implementer.fast === true,
      profile,
    );
    proof.expect(
      "the item reaches its first turn",
      purposes.indexOf("prepare") >= 0 &&
        purposes.indexOf("prepare") < purposes.indexOf("implement"),
      purposes,
    );
  },
} satisfies Proof;

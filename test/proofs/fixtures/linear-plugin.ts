import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { join } from "node:path";
import { LINEAR_PROVIDER } from "../../../src/core";
import { listWorkItems } from "../../../src/db";
import {
  createFakeTracker,
  createLinearIssueProvider,
  createLinearSessionMirror,
  createMemoryLinearMirrorState,
  linearSourceDefinition,
  type LinearSessionMirrorOptions,
} from "../../../src/linear";
import { findOpenQuestion } from "../../../src/questions";
import { wireSources } from "../../wire-sources";
import type { Proof } from "../harness";
import nativeWork from "../native-work-merged";
import { ADMIN, seedStandaloneWorkspace } from "./standalone-workspace";
import { widgetAgent } from "./widget-agent";

const SECRET = "fake-linear-webhook-secret";
const ISSUE = "issue-widgets";
const AGENT_SESSION = "agent-session-1";
const QUESTION = "Include archived widgets?";
const ANSWER = "No, count only active widgets.";

function delegation() {
  const now = Date.now();
  const createdAt = new Date(now).toISOString();
  const body = JSON.stringify({
    type: "AgentSessionEvent",
    action: "created",
    organizationId: "org-1",
    createdAt,
    agentSession: {
      id: AGENT_SESSION,
      issue: { id: ISSUE, identifier: "WID-7" },
      creatorId: "linear-ada",
      createdAt,
    },
    webhookTimestamp: now,
  });
  return new Request("https://paws.example.test/webhooks/linear", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "linear-delivery": "delegation-1",
      "linear-signature": createHmac("sha256", SECRET).update(body).digest("hex"),
    },
    body,
  });
}

/* Why: Linear keeps one activity per id, so a repeated send with the same id shows once. */
function sessionsById(tracker: ReturnType<typeof createFakeTracker>) {
  const posted = new Set<string>();
  const sessions: LinearSessionMirrorOptions["sessions"] = {
    async createActivity(update, options, session) {
      const repeated = options?.reconcile && update.id !== undefined && posted.has(update.id);
      const receipt = repeated ? { id: update.id! } : await tracker.createActivity(update, options);
      if (update.id !== undefined) posted.add(update.id);
      if (session) await tracker.updateSession(session, options);
      return receipt;
    },
    async createElicitation(question, options) {
      if (options?.reconcile && question.id !== undefined && posted.has(question.id))
        return { id: question.id };
      const receipt = await tracker.createElicitation(question, options);
      if (question.id !== undefined) posted.add(question.id);
      return receipt;
    },
    updateSession: tracker.updateSession,
    createSessionOnIssue: tracker.createSessionOnIssue,
  };
  return sessions;
}

export function linearPluginProof(mirrorOn: boolean, file: string): Proof {
  return {
    covers: [
      "packages/plugin-linear/src/linear/issue-provider.ts",
      "packages/plugin-linear/src/linear/session-mirror.ts",
      "src/source-wiring/**",
      "src/session-mirror/**",
      "test/proofs/fixtures/linear-plugin.ts",
      `test/proofs/${file}.ts`,
    ],
    summary: `A delegated Linear issue runs through the plugin to a merge with the session mirror ${mirrorOn ? "on" : "off"}. The built-in Linear path is never called.`,
    forbidLinear: true,
    startupGates: nativeWork.startupGates,
    agent(input) {
      if (input.purpose === "implement" && !input.prompt.includes(ANSWER))
        return [{ type: "ask_team", question: QUESTION }];
      return widgetAgent(input);
    },
    async run(proof) {
      await seedStandaloneWorkspace(proof);
      const tracker = createFakeTracker([
        {
          linearIssueId: ISSUE,
          identifier: "WID-7",
          title: "Count widgets",
          description: "Write the shelf count to widgets.txt.",
          acceptanceCriteria: null,
          subIssues: [],
        },
      ]);
      const mirror = createLinearSessionMirror({
        instance: LINEAR_PROVIDER,
        sessions: sessionsById(tracker),
        state: createMemoryLinearMirrorState(),
        settings: async () => ({ mirror: mirrorOn, detail: "standard" }),
      });
      const home = process.env.PAWS_HOME!;
      const { intake, sessionMirror, deliverIssueUpdate } = await wireSources(proof.store, {
        paths: { home, secretsDir: join(home, "secrets") },
        issueProviders: [
          {
            instance: LINEAR_PROVIDER,
            definition: linearSourceDefinition,
            sessionMirror: mirror,
            provider: createLinearIssueProvider({
              tracker: {
                loadEpic: tracker.loadEpic,
                listDeps: tracker.listDeps,
                setStatus: tracker.setStatus,
                createIssueAttachment: tracker.createIssueAttachment!,
              },
              webhookSecret: async () => SECRET,
              users: async (id) =>
                id === "linear-ada" ? { id, name: "Ada", email: "ada@example.test" } : null,
              connection: async () => ({ connected: true }),
              mirror,
            }),
          },
        ],
      });
      proof.deliverIssueUpdates(deliverIssueUpdate);
      try {
        await sessionMirror.sync();
        for (let i = 0; i < 2; i++)
          assert.equal((await intake.handleWebhook(LINEAR_PROVIDER, delegation())).status, 200);
        await intake.drain();
        const items = await listWorkItems(proof.store);
        const item = items[0];
        proof.expect(
          "a repeated delegation starts one item",
          items.length === 1 && item?.issue?.externalId === ISSUE,
          items.map((row) => row.key),
        );
        assert(item);
        await proof.dispatch();
        const question = () => findOpenQuestion(proof.store, item.sessionId);
        assert(await proof.waitFor("the agent asks", async () => !!(await question()), 20000));
        await sessionMirror.deliver();
        const asked = tracker.questions.map((entry) => entry.body);
        proof.expect(
          mirrorOn ? "Linear shows the question" : "Linear doesn't show the question",
          mirrorOn ? asked.length === 1 && asked[0]!.includes(QUESTION) : asked.length === 0,
          asked,
        );
        const open = await question();
        assert(open);
        const result = await proof.answerQuestionInPaws({
          questionId: open.id,
          answer: ANSWER,
          answeredBy: "paws:" + ADMIN,
          answeredByName: "Ada",
        });
        proof.expect("Paws accepts the answer", result === "answered", result);
        await proof.waitFor(
          "Linear gets the final status",
          () => tracker.statuses.at(-1)?.stateType === "completed",
          60000,
        );
        await sessionMirror.deliver();
        proof.expect(
          "the item merged in the fixture repository",
          (await proof.itemState()) === "merged",
          await proof.transitions(),
        );
        const statuses = tracker.statuses.map((update) => update.stateType);
        proof.expect(
          "the Linear issue starts and completes",
          statuses[0] === "started" && statuses.at(-1) === "completed",
          statuses,
        );
        const page = `/dashboard/issues/${item.id}`;
        const attached = tracker.attachments.map((entry) => entry.url);
        proof.expect(
          "the Linear issue has one link to the Paws session and one to the pull request",
          attached.length === 2 &&
            attached.filter((url) => url.endsWith(page)).length === 1 &&
            attached.filter((url) => url.endsWith("/pull/1")).length === 1,
          attached,
        );
        const linked = new Set(
          tracker.sessionUpdates.flatMap((update) =>
            (update.addedExternalUrls ?? []).map((entry) => entry.url),
          ),
        );
        proof.expect(
          "the agent session links only the pull request",
          linked.size === 1 &&
            [...linked][0]!.endsWith("/pull/1") &&
            tracker.sessionUpdates.every((update) => update.sessionId === AGENT_SESSION),
          tracker.sessionUpdates,
        );
        const progress = tracker.progress.map((entry) => entry.body ?? "");
        proof.expect(
          mirrorOn
            ? "the agent session shows the work and the answer given in Paws"
            : "the agent session shows only the acknowledgement",
          mirrorOn
            ? progress.length > 2 && progress.some((body) => body.startsWith("Answered in Paws"))
            : progress.length === 1,
          progress,
        );
      } finally {
        await intake.stop();
        await sessionMirror.stop();
      }
    },
  };
}

import assert from "node:assert/strict";
import { join } from "node:path";
import { listWorkItems } from "../../src/db";
import { createFakeIssueProvider, fakeIssueProviderDefinition } from "../../src/plugins";
import { findOpenQuestion } from "../../src/questions";
import { wireSources } from "../wire-sources";
import { ADMIN, seedStandaloneWorkspace } from "./fixtures/standalone-workspace";
import { widgetAgent } from "./fixtures/widget-agent";
import type { Proof } from "./harness";
import nativeWork from "./native-work-merged";

const questionBody = "Include archived widgets?";
const answer = "No, count only active widgets.";
export default {
  covers: [
    "src/issue-intake/**",
    "src/plugins/fake-issue-provider.ts",
    "src/source-wiring/**",
    "src/work-start/from-issue.ts",
    "src/questions/**",
    "test/proofs/fake-issue-provider.ts",
  ],
  summary:
    "A signed fake issue arrives twice. One item asks a question in Paws, resumes after the answer and reports its pull request and final status to the source.",
  forbidLinear: true,
  startupGates: nativeWork.startupGates,
  agent(input) {
    if (input.purpose === "implement" && !input.prompt.includes(answer)) {
      return [{ type: "ask_team", question: questionBody }];
    }
    return widgetAgent(input);
  },
  async run(proof) {
    await seedStandaloneWorkspace(proof);
    const provider = createFakeIssueProvider();
    const home = process.env.PAWS_HOME!;
    const { intake, deliverIssueUpdate } = await wireSources(proof.store, {
      paths: { home, secretsDir: join(home, "secrets") },
      issueProviders: [
        { instance: provider.instance, definition: fakeIssueProviderDefinition, provider },
      ],
    });
    proof.deliverIssueUpdates(deliverIssueUpdate);
    const externalId = "widget-counter";
    provider.addIssue({
      externalId,
      key: "FAKE-7",
      title: "Count widgets",
      description: "Write the shelf count to widgets.txt.",
    });
    provider.users.set("ada", { id: "ada", name: "Ada", email: "ada@example.test" });
    try {
      provider.users.set("outsider", {
        id: "outsider",
        name: "Outsider",
        email: "outsider@example.test",
      });
      const denied = provider.record({ externalId, event: "start_requested", actorId: "outsider" });
      assert.equal(
        (await intake.handleWebhook(provider.instance, provider.deliver([denied]).request)).status,
        200,
      );
      await intake.drain();
      proof.expect(
        "a signed request by a non-member starts no work",
        (await listWorkItems(proof.store)).length === 0,
      );
      const event = provider.record({ externalId, event: "start_requested", actorId: "ada" });
      for (let i = 0; i < 2; i++) {
        const delivery = provider.deliver([event], { deliveryId: "widgets-delivery" });
        assert.equal((await intake.handleWebhook(provider.instance, delivery.request)).status, 200);
      }
      await intake.pollOnce(provider.instance);
      await intake.drain();
      const items = await listWorkItems(proof.store);
      const item = items[0];
      proof.expect(
        "replaying the webhook and polling produce one item",
        items.length === 1 && item?.issue?.externalId === externalId,
        items.map((row) => row.key),
      );
      assert(item);
      await proof.dispatch();
      const question = () => findOpenQuestion(proof.store, item.sessionId);
      assert(
        await proof.waitFor("the agent asks in Paws", async () => !!(await question()), 20000),
      );
      const open = await question();
      assert(open);
      proof.expect(
        "the question appears on the Paws session",
        open.body.includes(questionBody),
        open.body,
      );
      const result = await proof.answerQuestionInPaws({
        questionId: open.id,
        answer,
        answeredBy: "paws:" + ADMIN,
        answeredByName: "Ada",
      });
      proof.expect("Paws accepts the member's answer", result === "answered", result);
      await proof.waitFor(
        "the fake provider receives the final status",
        () => provider.statuses.at(-1)?.status === "done",
        60000,
      );
      const turns = proof.launches.filter((launch) => launch.purpose === "implement");
      proof.expect(
        "the answer reaches the resumed implementation",
        turns.length === 2 && turns[1]!.prompt.includes(answer),
        turns.length,
      );
      proof.expect(
        "the item merged in the fixture repository",
        (await proof.itemState()) === "merged" &&
          (await proof.originMainFiles()).includes("widgets.txt"),
        await proof.transitions(),
      );
      proof.expect(
        "the source has one link to the Paws session",
        provider.sessionLinks.length === 1 &&
          provider.sessionLinks[0]?.url.endsWith("/dashboard/issues/" + item.id) === true,
        provider.sessionLinks,
      );
      proof.expect(
        "the pull request link reflects the merge",
        provider.pullLinks.length === 1 && provider.pullLinks[0]?.pull.state === "merged",
        provider.pullLinks,
      );
      proof.expect(
        "the source saw the item start, enter review and finish",
        provider.statuses.map((s) => s.status).join(",") === "started,in_review,done",
        provider.statuses,
      );
    } finally {
      await intake.stop();
    }
  },
} satisfies Proof;

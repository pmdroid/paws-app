import { syncSteps } from "../../src/db";
import { workspaceWithRunners } from "../runner-slot-fixture";
import { ACME, type Proof } from "./harness";

const missing = "gpt-6.2-sol";
const available = "gpt-6.1-sol";
let runnerId: string;
let offered = available;

export default {
  covers: ["src/runner-placement/**", "src/loop/orchestrator.ts", "src/loop/runner-wait.ts"],
  summary:
    "Each unavailable model prompts once, and a later answer can return to the original model.",
  config: `[agents.defaults.implementer]\nagent = "codex"\nmodel = "${missing}"\n`,
  agent: () => [],
  itemRunners: (_q, _item, profile) =>
    syncSteps(() => ({
      repository: ACME.repository,
      ...profile,
      runners: [
        {
          id: runnerId,
          name: "runner",
          hostConfig: null,
          ...(profile.model !== offered
            ? {
                rejection: `codex doesn't offer ${profile.model}`,
                code: "model_not_offered",
                models: [offered, ...Array.from({ length: 8 }, (_, index) => `extra-${index}`)],
              }
            : { rejection: null }),
        },
      ],
    })),
  async run(proof) {
    offered = available;
    runnerId = await (
      await workspaceWithRunners(proof.store, ACME.repository)
    ).pair("runner", 1, null);
    await proof.delegate();
    await proof.waitFor("model question", () => proof.linear.questions.length > 0);
    await proof.dispatch();
    await proof.flushLinear();
    proof.expect(
      "one question offers the available model before any turn",
      proof.linear.questions.length === 1 &&
        proof.launches.length === 0 &&
        JSON.stringify(proof.linear.elicitationInputs).includes(available) &&
        (proof.linear.questions[0]?.body ?? "").includes(
          `No runner offers codex ${missing} for this repository. Pick another model or sign in with an account that offers it.\n\nReply`,
        ),
      proof.linear.elicitationInputs,
    );
    offered = missing;
    await proof.answerInLinear(available);
    await proof.waitFor("second model question", () => proof.linear.questions.length === 2);
    proof.expect(
      "the second question offers the restored model before any turn",
      proof.launches.length === 0 &&
        JSON.stringify(proof.linear.elicitationInputs.at(-1)).includes(missing),
      proof.linear.elicitationInputs,
    );
    await proof.answerInLinear(missing);
    await proof.waitFor("first implementer turn", () =>
      proof.launches.some(({ purpose }) => purpose === "implement"),
    );
    proof.expect(
      "implementation uses the selected model",
      proof.launches.find(({ purpose }) => purpose === "implement")?.profile?.model === missing,
      proof.launches.map(({ profile }) => profile),
    );
  },
} satisfies Proof;

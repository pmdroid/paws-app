import { join } from "node:path";
import { getLinkAsk } from "../../src/db";
import { runnerCheckout } from "../helpers";
import { type Proof } from "./harness";
import rounds from "./review-rounds-early";

const REASON = "Recommended: split. The diff is 1,200 lines, too big to converge in review.";
const P1 = { severity: "P1", explanation: "lost.", evidence: "shelf" } as const;
let [reviews, commits] = [0, 0];

export default {
  ...rounds,
  publicUrl: undefined,
  covers: ["src/loop/review-rounds.ts", "src/loop/orchestrator.ts", "src/loop/narrow-back.ts"],
  summary:
    "A first failed review on a 1,200-line diff asks at once with Split recommended, also without a public address; after Allow more rounds the next failed round on the same diff starts a fix round.",
  reviewer: {
    review: async () => ({
      session: "acme-review",
      model: "acme-review-model",
      provider: "acme",
      findings: ++reviews <= 2 ? [{ ...P1, location: "widgets.txt:1" }] : [],
    }),
  },
  agent(input) {
    if (!["implement", "fix"].includes(input.purpose)) return [];
    const cwd = runnerCheckout(process.env.PAWS_HOME!, input.itemId);
    const git = (...args: string[]) => ({ type: "terminal", command: "git", args, cwd }) as const;
    return [
      { type: "fs_write", path: join(cwd, "widgets.txt"), content: `shelf: ${++commits}\n` },
      { type: "fs_write", path: join(cwd, "admission.txt"), content: "grant\n".repeat(1198) },
      git("add", "-A"),
      git("-c", "user.name=A", "-c", "user.email=a@acme.test", "commit", "-qm", "Count"),
    ];
  },
  async run(proof) {
    await proof.start();
    await proof.waitFor("the size question", async () => (await proof.openQuestion()) !== null);
    const question = (await proof.openQuestion())!;
    const ask = (await getLinkAsk(proof.store, question.id))!;
    proof.expect(
      "the first failed review asks for size with Split recommended, before any fix round",
      reviews === 1 &&
        commits === 1 &&
        ask.link === "" &&
        ask.detail.includes(REASON) &&
        question.options[0] === "Split the issue",
      { reviews, commits, detail: ask.detail, options: question.options },
    );
    await proof.decide("continue");
    const ended = ["merged", "failed", "manual", "awaiting_input"];
    const state = async () => (await proof.itemState()) ?? "";
    await proof.waitFor("the item ends", async () => ended.includes(await state()), 120_000);
    proof.expect(
      "after Allow more rounds the second failed review starts a fix round and the third passes",
      (await state()) === "merged" && reviews === 3 && commits === 3,
      { state: await state(), reviews, commits },
    );
  },
} satisfies Proof;

import { stage } from "../stage-fixture";
import fixRound from "./closeout-fix-round";
import type { Proof } from "./harness";

const attempts: { round: number; head: string }[] = [];
const finding = "widgets.txt is missing the line: shelf b: 7";

export default {
  covers: [
    "src/loop/verify-stages.ts",
    "src/loop/stage-context.ts",
    "src/closeout-spec/verify.ts",
    "src/closeout/run.ts",
  ],
  summary:
    "A blocked verifier retries the same head without spending a round. Its finding restarts the implementer and the new candidate passes.",
  config: "[experimental]\nplugin_system = true\n",
  policy: `specVersion: "0.1"
items:
  - id: shelves
    kind: verify-widgets
    config: {}
    gate: beforePR
`,
  verifyStages: [
    {
      displayName: "Check shelves",
      plugin: stage([], async ({ head, round }) => {
        attempts.push({ head, round });
        if (attempts.length === 1) return { kind: "blocked", reason: "Shelf service unavailable" };
        if (head === attempts[0]!.head)
          return {
            kind: "send_back",
            findings: [
              {
                severity: "P1",
                location: "widgets.txt:1",
                explanation: finding,
                evidence: "Only shelf a was counted.",
              },
            ],
            evidence: [],
          };
        return { kind: "pass", evidence: [] };
      }),
    },
  ],
  agent: fixRound.agent,
  async run(proof) {
    attempts.length = 0;
    await proof.start();
    const blocked = await proof.waitFor(
      "the verifier asks for a retry",
      async () => (await proof.itemState()) === "awaiting_input",
    );
    await proof.flushPosts();
    const retry = (await proof.questions()).find((q) =>
      (q.options as string[] | null)?.includes("Retry Closeout"),
    );
    proof.expect(
      "The blocked stage offers a retry before a pull request",
      blocked && !!retry && proof.github.opened.length === 0,
      { attempts, questions: await proof.questions() },
    );
    if (!retry) return;
    await proof.answer("Retry Closeout");
    const done = await proof.waitFor(
      "the corrected candidate merges",
      async () => (await proof.itemState()) === "merged",
      120000,
    );
    const fixes = proof.launches.filter((launch) => launch.purpose === "fix");
    proof.expect(
      "Retry runs on the same head and spends no fix round",
      attempts[0]?.round === 1 && attempts[1]?.round === 1 && attempts[0].head === attempts[1].head,
      attempts,
    );
    proof.expect(
      "A single fix turn gets the verifier finding",
      fixes.length === 1 && fixes[0]!.prompt.includes(finding),
      await proof.transitions(),
    );
    proof.expect(
      "A pass on a different head allows the merge",
      done &&
        attempts[2]?.round === 2 &&
        attempts[2].head !== attempts[0]?.head &&
        (await proof.originMainLog()).includes("Count shelf b"),
      attempts,
    );
  },
} satisfies Proof;

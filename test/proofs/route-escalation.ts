import type { AgentProfile, AgentProfiles } from "../../src/config";
import { agentsYaml } from "../fixture-agents";
import { join } from "node:path";
import { getRunProfileSteps, syncSteps } from "../../src/db";
import { parseRepositoryConfig } from "../../src/repository-config";
import { ACME, type Proof } from "./harness";

const ASKED = "failed again on";
const RESTART = "Restart on claude opus";
const FINDING = "Acme must count shelf b";
const estimate = { paths: ["widgets.txt"], files: 1, lines: 1, confident: true };
let [reviews, commits] = [0, 0];
const reviewer: AgentProfile = { agent: "codex", model: "gpt" };
const agents: AgentProfiles = { implementer: { agent: "claude", model: "opus" }, reviewer };
const presets: Record<string, AgentProfiles> = {
  small: { implementer: { agent: "claude", model: "sonnet" }, reviewer },
};

const commit = (cwd: string): ReturnType<Proof["agent"]> => [
  { type: "fs_write", path: join(cwd, "widgets.txt"), content: `${++commits}\n` },
  {
    type: "terminal",
    command: "git",
    args: ["-c", "user.name=A", "-c", "user.email=a@acme.test", "commit", "-qam", "Count"],
    cwd,
  },
];

export default {
  covers: ["src/loop/route-escalation.ts", "src/loop/question-effects.ts"],
  summary:
    "A routed item whose review fails on a second head asks whether to restart on the default implementer; Restart starts a fresh unrouted run with the findings and the item merges.",
  files: {
    "widgets.txt": "0\n",
    ".agents/skills/acme-review/SKILL.md":
      "---\nname: acme-review\ndescription: Acme review\n---\nReview the change.",
  },
  readRepositoryConfig: async () =>
    parseRepositoryConfig(
      `${agentsYaml(agents, presets)}  routing:\n    - { name: shelves, preset: small, paths: ["*.txt"], max_files: 2, max_lines: 40 }\n`,
    ),
  repositoryProfile: (_q, _id, _role, profile) => syncSteps(() => profile as AgentProfile),
  reviewer: {
    review: async () => ({
      session: "acme-review",
      model: "acme-review-model",
      provider: "acme",
      findings:
        reviews++ < 2
          ? [{ severity: "P1", location: "widgets.txt:1", explanation: FINDING, evidence: "b" }]
          : [],
    }),
  },
  policy: `specVersion: "0.1"
retry:
  maxFailedAttemptsPerItem: 5
  maxFailedReviewAttempts: 5
  scope: task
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
  agent: (input) => (["implement", "fix"].includes(input.purpose) ? commit(input.worktree) : []),
  async run(proof) {
    reviews = 0;
    commits = 0;
    await proof.start(ACME, { estimate });
    const turns = () =>
      proof.launches.filter((launch) => ["implement", "fix"].includes(launch.purpose));
    const asked = async () => (await proof.questions()).filter((ask) => ask.body.includes(ASKED));
    await proof.waitFor("the route question", async () => (await asked()).length > 0, 120_000);
    const question = (await proof.openQuestion())!;
    proof.expect(
      "the second failed review asks once with both options and no findings restart",
      reviews === 2 &&
        turns().length === 2 &&
        question.reason === "route_escalation" &&
        Bun.deepEquals(question.options, [RESTART, "Keep the shelves route"]),
      { reviews, turns: turns().length, question },
    );
    proof.expect(
      "the routed run used the preset implementer",
      turns().every((launch) => launch.profile?.model === "sonnet"),
      turns().map((launch) => launch.profile),
    );
    await proof.answer(RESTART);
    await proof.waitFor("merge", async () => (await proof.itemState()) === "merged", 120_000);
    const fresh = turns().at(-1);
    proof.expect(
      "Restart runs the default implementer with the findings",
      fresh?.profile?.model === "opus" && fresh.prompt.includes(FINDING),
      { profile: fresh?.profile, prompt: fresh?.prompt },
    );
    const runId = (await proof.itemRunId())!;
    const snapshot = (await proof.store.run((q) => getRunProfileSteps(q, runId))) as {
      routeDisabled?: string;
      sources?: { implementer?: string };
    };
    proof.expect(
      "the fresh run's snapshot shows the route disabled by the person",
      runId !== question.runId &&
        snapshot.routeDisabled === "escalated" &&
        snapshot.sources?.implementer === "repository",
      snapshot,
    );
  },
} satisfies Proof;

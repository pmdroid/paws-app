import { join } from "node:path";
import { createCloseoutGate } from "../../src/closeout";
import { getLinkAsk, listCloseoutBypassChecks } from "../../src/db";
import { ACME, type Proof } from "./harness";

const CHECK = "proof";
const QUESTION = "The proof check fails on main too. What should I do?";
const REASON = "The widget recorder fails on main too.";
const APPROVED = "Seen on main as well.";
let gateRuns = 0;
let turns: string[] = [];

export default {
  covers: [
    "src/loop/bypass-request.ts",
    "src/loop/orchestrator.ts",
    "src/loop/closeout-help.ts",
    "src/closeout/run.ts",
    "src/plugins/builtins/implement/prompt.ts",
  ],
  summary:
    "An agent can't offer a bypass in its own question. It asks for one on the unchanged commit, a person gets the bypass card with its reason at once, and approval merges the work. Nothing runs the checks a second time.",
  publicUrl: "https://paws.example",
  policy: `specVersion: "0.1"
items:
  - { id: ${CHECK}, kind: command, gate: beforePR, exec: ["false"], timeoutSeconds: 30 }
  - { id: lint, kind: command, gate: beforePR, exec: ["true"], timeoutSeconds: 30 }
`,
  closeoutGate(options) {
    const gate = createCloseoutGate(options);
    return {
      ...gate,
      run(input) {
        gateRuns += 1;
        return gate.run(input);
      },
    };
  },
  agent({ purpose, worktree }) {
    turns.push(purpose);
    if (purpose === "implement")
      return [{ type: "fs_write", path: join(worktree, "widgets.txt"), content: "12\n" }];
    if (purpose !== "fix") return [];
    return [
      { type: "ask_team", question: QUESTION, options: ["Bypass proof", "Fix main first"] },
      {
        type: "host_tool",
        name: "request_bypass",
        arguments: { checks: [CHECK], reason: REASON },
      },
    ];
  },
  async run(proof) {
    gateRuns = 0;
    turns = [];
    await proof.start(ACME);
    const card = await proof.waitFor(
      "the bypass card",
      async () => (await proof.openQuestion(ACME))?.kind === "link",
    );
    if (!card) throw new Error("Missing bypass card");
    const question = (await proof.openQuestion(ACME))!;
    const posted = await proof.questions(ACME);
    proof.expect(
      "the agent's own question with a bypass option is never posted",
      posted.length === 1 && !posted.some(({ body }) => body.includes(QUESTION)),
      posted,
    );
    const link = await getLinkAsk(proof.store, question.id);
    const checks = await listCloseoutBypassChecks(proof.store, question.id);
    proof.expect(
      "the person gets the bypass card for the named check with the agent's reason",
      link?.kind === "bypass" &&
        question.body.includes(REASON) &&
        checks.map(({ checkId }) => checkId).join() === CHECK &&
        checks[0]?.approvedAt === null,
      { link, checks, body: question.body },
    );
    const before = [...turns];
    proof.expect(
      "the card needs no second run of the checks and no fix turn after the request",
      gateRuns === 1 && before.join() === "implement,fix",
      { turns: before, gateRuns },
    );
    const answer = await proof.decide("approve", {
      note: null,
      bypasses: [{ checkId: CHECK, reason: APPROVED }],
    });
    const merged = await proof.waitFor(
      "merged",
      async () => (await proof.itemState(ACME)) === "merged",
    );
    const events = (await proof.transitions()).map(({ event }) => event);
    proof.expect(
      "approval merges the work without another turn or another run of the checks",
      answer === "answered" &&
        merged &&
        turns.length === before.length &&
        gateRuns === 1 &&
        events.filter((event) => event === "closeout_accepted").length === 1,
      { answer, state: await proof.itemState(ACME), turns, gateRuns, events },
    );
  },
} satisfies Proof;

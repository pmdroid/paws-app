import { join } from "node:path";
import { createCloseoutGate, type RulecheckEvaluation } from "../../src/closeout";
import { saveSessionDone } from "../../src/db";
import { widgetAgent } from "./fixtures/widget-agent";
import { ACME, ACME_B, type Proof } from "./harness";

const findings = [
  {
    ruleId: "format",
    path: "widgets.txt",
    line: 8,
    column: 1,
    remediation: "Use one widget per line.",
  },
  {
    ruleId: "format",
    path: "widgets.txt",
    line: 2,
    column: 1,
    remediation: "Add the widget name.",
  },
];
const lines = [
  "[format] widgets.txt:2 — Add the widget name.",
  "[format] widgets.txt:8 — Use one widget per line.",
];
const blockedHeads: string[] = [];
const origin = "https://paws.example";

export default {
  covers: [
    "src/closeout/summary.ts",
    "src/loop/merge-jobs.ts",
    "src/loop/orchestrator.ts",
    "src/loop/pull-request-response.ts",
  ],
  summary:
    "Rulecheck reports monitor findings in the PR and Linear response and sends one fixing thought for a repeated enforce failure on the same head.",
  publicUrl: origin,
  secondIssue: true,
  closeoutGate(options) {
    const gate = createCloseoutGate(options);
    return {
      ...gate,
      run(input) {
        const monitor = input.taskLabel === ACME.identifier;
        if (!monitor && blockedHeads.length < 2) blockedHeads.push(input.headSha);
        const clean = !monitor && blockedHeads.length === 2 && input.headSha !== blockedHeads[0];
        const rulecheck: RulecheckEvaluation = {
          mode: monitor ? "shadow" : "enforce",
          outcome: clean ? "clean" : "findings",
          findings: clean ? [] : findings,
          ...(monitor ? { findingsOmitted: 1 } : {}),
          version: "0.2.1",
          stderrTail: "",
        };
        return gate.run({ ...input, rulecheck });
      },
    };
  },
  agent(input) {
    if (input.purpose === "fix" && blockedHeads.length === 2)
      return [
        {
          type: "fs_write",
          path: join(input.worktree, "widgets.txt"),
          content: "widget: 12\n",
        },
      ];
    return widgetAgent(input);
  },
  async run(proof) {
    await saveSessionDone(proof.store, { sessionDone: "pull_request", sessionQuietMinutes: 10 });
    await proof.delegate();
    const merged = await proof.waitFor(
      "the monitor-mode item merges",
      async () => (await proof.itemState()) === "merged",
    );
    await proof.flushLinear();
    const monitorResponse = proof.linear.progress.find(
      ({ kind, body }) => kind === "response" && body.startsWith("Opened "),
    )?.body;
    const pr = proof.github.opened[0]?.body;
    const details = [
      ...lines,
      `…and 1 more on the item page: ${origin}/dashboard/issues/${ACME.identifier}`,
    ];
    proof.expect(
      "the PR lists the sorted findings and item link below the monitor count",
      merged && pr?.includes(["rulecheck: 3 findings (monitor)", ...details].join("  \n")) === true,
      pr,
    );
    proof.expect(
      "the Linear response lists the monitor findings and item link",
      monitorResponse?.includes(
        ["Rulecheck found 3 issues (monitor mode, not blocking):", ...details].join("\n"),
      ) === true,
      monitorResponse,
    );
    await proof.pushToMain("widgets.txt", "inventory pending\n", "Reset widget inventory");
    await proof.delegate(ACME_B);
    const cleaned = await proof.waitFor(
      "the enforce-mode item publishes its clean head",
      () =>
        proof.linear.progress.filter(
          ({ kind, body }) => kind === "response" && body.startsWith("Opened "),
        ).length === 2,
    );
    const thoughts = proof.linear.progress.filter(({ body }) =>
      body.startsWith("Rulecheck found 2 issues; the agent is fixing them:"),
    );
    proof.expect(
      "two enforce restarts on the same head produce one fixing thought",
      blockedHeads.length === 2 &&
        blockedHeads[0] === blockedHeads[1] &&
        proof.launches.filter(({ purpose }) => purpose === "fix").length === 2 &&
        thoughts.length === 1 &&
        thoughts[0]?.kind === "thought" &&
        thoughts[0].body ===
          ["Rulecheck found 2 issues; the agent is fixing them:", ...lines].join("\n"),
      { blockedHeads, thoughts },
    );
    const cleanResponse = proof.linear.progress.findLast(
      ({ kind, body }) => kind === "response" && body.startsWith("Opened "),
    )?.body;
    proof.expect(
      "the response for the clean head has no Rulecheck paragraph",
      cleaned && cleanResponse?.includes("Rulecheck found") === false,
      cleanResponse,
    );
  },
} satisfies Proof;

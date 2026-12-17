import { expect, test } from "bun:test";
import type { AgentProfile } from "../src/config";
import { syncSteps } from "../src/db";
import { parseRepositoryConfig } from "../src/repository-config";
import { reviewsFailedTwice, routeEscalationOptions } from "../src/loop/route-escalation";
import { CHANGED_LINE_P1, runCiFix } from "./loop-e2e-support";

const settings = {
  defaults: {
    implementer: { agent: "claude", model: null },
    reviewer: { agent: "codex", model: "test-codex-model" },
  },
  presets: {
    small: {
      implementer: { agent: "claude", model: "test-claude-model" },
      reviewer: { agent: "codex", model: "test-codex-model" },
    },
  },
} as const;

function routed(answer?: string, rounds = 2, routing = true) {
  return runCiFix({
    failRounds: 0,
    linearTaskModes: true,
    agentSettings: settings,
    ...(answer === undefined ? {} : { answer }),
    classification: JSON.stringify({
      mode: "code",
      estimate: { paths: ["ok.txt"], files: 1, lines: 1, confident: true },
    }),
    profiles: {
      readRepositoryConfig: async () =>
        parseRepositoryConfig(
          routing
            ? `version: 1\nagents:\n  routing:\n    - { name: text, preset: small, paths: ["*.txt"], max_files: 2, max_lines: 40 }\n`
            : "version: 1\n",
        ),
      repositoryProfile: (_q, _id, _role, profile) => syncSteps(() => profile as AgentProfile),
    },
    findings: (round) => (round <= rounds ? [CHANGED_LINE_P1] : []),
  });
}

const ASK = "Review adversarial-review failed again on";

test("a routed item's second failed review asks once instead of restarting", async () => {
  const result = await routed();
  expect(result.state, result.detail).toBe("awaiting_input");
  expect(result.implementRuns, result.detail).toBe(2);
  expect(result.resumes, result.detail).toHaveLength(1);
  expect(result.questions, result.detail).toHaveLength(1);
  expect(result.questions[0]).toContain(ASK);
  expect(result.questions[0]).toContain("**Restart on claude**");
  expect(result.questions[0]).toContain("**Keep the text route**");
}, 120_000);

test("Restart starts a fresh run on the default implementer with the findings", async () => {
  const result = await routed("Restart on claude");
  expect(result.state, result.detail).toBe("merged");
  expect(result.resumes, result.detail).toContainEqual(
    expect.objectContaining({ reason: "answer", freshRun: true }),
  );
  expect(result.prompts[2]).toContain("ok.txt:1");
  const [first, fresh] = result.snapshots;
  expect(first).toMatchObject({ routeDisabled: "escalated", sources: { implementer: "route" } });
  expect(fresh).toMatchObject({
    routeDisabled: "escalated",
    route: { none: "route text disabled: a person chose the default implementer" },
    routeExceeded: { implementer: { agent: "claude", model: null } },
    sources: { implementer: "workspace" },
  });
}, 120_000);

test("Keep sends the findings back to the routed implementer and doesn't ask again", async () => {
  const result = await routed("Keep the text route", 3);
  expect(result.state, result.detail).toBe("merged");
  expect(result.questions, result.detail).toHaveLength(1);
  expect(result.implementRuns, result.detail).toBe(4);
  expect(result.prompts[2]).toContain("ok.txt:1");
  expect(result.snapshots, result.detail).toHaveLength(1);
  expect(result.snapshots[0]).toMatchObject({
    routeEscalation: "kept",
    sources: { implementer: "route" },
  });
}, 120_000);

test("a reply in words restarts with that guidance and keeps the route", async () => {
  const result = await routed("Check the grant expiry before the refresh.");
  expect(result.state, result.detail).toBe("merged");
  expect(result.prompts[2]).toContain("Check the grant expiry before the refresh.");
  expect(result.snapshots, result.detail).toHaveLength(1);
  expect(result.snapshots[0]).toMatchObject({ routeEscalation: "kept" });
}, 120_000);

test("an unrouted item's second failed review restarts with the findings as before", async () => {
  const result = await routed(undefined, 2, false);
  expect(result.state, result.detail).toBe("merged");
  expect(result.implementRuns, result.detail).toBe(3);
  expect(result.questions.filter((body) => body.includes(ASK))).toEqual([]);
}, 120_000);

const route = {
  name: "text",
  unrouted: { agent: "claude", model: "opus" },
};

test("only a live matched route with no earlier answer qualifies", () => {
  const live = { route, sources: { implementer: "route" } };
  expect(routeEscalationOptions(live)).toEqual(["Restart on claude opus", "Keep the text route"]);
  expect(routeEscalationOptions({ ...live, route: { name: "text" } })?.[0]).toBe(
    "Restart on the default implementer",
  );
  for (const snapshot of [
    { ...live, routeDisabled: "scope_exceeded" },
    { ...live, routeEscalation: "kept" },
    { ...live, routeEscalation: "asked" },
    { ...live, sources: { implementer: "workspace" } },
    { ...live, route: { none: "no rule matched" } },
    null,
  ])
    expect(routeEscalationOptions(snapshot)).toBeNull();
});

test("a review counts once it failed twice on the run, on one head or two; other checks never do", () => {
  const round = (
    head: string,
    startedAt: number,
    id = "review",
    kind = "review",
    attempt = 1,
    policyDigest = "p",
  ) =>
    ({
      head,
      policyDigest,
      startedAt,
      decision: "rejected",
      steps: [{ id, kind, state: "failed", attempt }],
    }) as never;
  const failing = [
    { id: "review", kind: "review", state: "failed" },
    { id: "test", kind: "command", state: "failed" },
  ];
  expect(reviewsFailedTwice([round("a", 5)], failing, 0)).toEqual([]);
  expect(reviewsFailedTwice([round("a", 5), round("a", 6)], failing, 0)).toEqual([]);
  const newPolicy = round("a", 6, "review", "review", 1, "q");
  expect(reviewsFailedTwice([round("a", 5), newPolicy], failing, 0)).toEqual(["review"]);
  expect(reviewsFailedTwice([round("a", 5, "review", "review", 2)], failing, 0)).toEqual([
    "review",
  ]);
  expect(reviewsFailedTwice([round("a", 1), round("b", 6)], failing, 2)).toEqual([]);
  expect(reviewsFailedTwice([round("a", 5), round("b", 6)], failing, 0)).toEqual(["review"]);
  const tests = [round("a", 5, "test", "command"), round("b", 6, "test", "command")];
  expect(reviewsFailedTwice(tests, failing, 0)).toEqual([]);
});

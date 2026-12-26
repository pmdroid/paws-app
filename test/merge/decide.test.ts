import { describe, expect, test } from "bun:test";
import { decideMerge } from "../../src/merge/decide";
import { withoutOwnThreads } from "../../src/merge/readiness";
import type { ChangeState, OpenThread } from "../../src/plugins";
import { BASE, changeState, HEAD, hostCheck, known, unread } from "./change-state";

const MINUTE = 60_000;
const PUSHED = Date.UTC(2026, 0, 2);
const WAYS = ["merge", "queue"] as const;

const decide = (parts: Partial<ChangeState>, minutes = 60, way: "merge" | "queue" = "merge") =>
  decideMerge({
    way,
    state: changeState(parts),
    publishedAt: PUSHED,
    now: PUSHED + minutes * MINUTE,
  });
const rules = (requiredChecks: string[]) =>
  known({ upToDate: false, queue: false, requiredChecks });
const thread = (comments: OpenThread["comments"]): OpenThread => ({
  id: "1",
  url: "https://code.example/thread/1",
  comments,
});

describe("what lets a change merge", () => {
  test("a change with every part known and green merges at its exact head and base", () => {
    for (const way of WAYS)
      expect(decide({}, 60, way)).toMatchObject({
        outcome: "ready",
        ready: { way, head: HEAD, base: BASE },
      });
  });

  const PARTS = [
    "checks",
    "missingRuns",
    "baseChecks",
    "openThreads",
    "rules",
    "review",
    "behindBase",
  ] as const;
  for (const part of PARTS)
    test(`an unknown ${part} stops a merge and a queue entry`, () => {
      for (const way of WAYS)
        expect(decide({ [part]: unread }, 60, way)).toMatchObject({
          outcome: "blocked",
          why: "unreadable",
        });
    });

  test("while the host doesn't say whether the change merges, it waits", () => {
    for (const way of WAYS)
      expect(decide({ merges: unread }, 60, way)).toMatchObject({ outcome: "pending" });
  });

  test("a missing review, requested changes, a conflict and a closed change stop it", () => {
    const { change } = changeState();
    for (const [parts, why] of [
      [{ review: known("required") }, "review"],
      [{ review: known("changes_requested") }, "review"],
      [{ merges: known("conflict") }, "conflict"],
      [{ change: { ...change, state: "closed" } }, "closed"],
      [{ change: { ...change, state: "merged" } }, "closed"],
    ] satisfies [Partial<ChangeState>, string][])
      for (const way of WAYS)
        expect(decide(parts, 60, way)).toMatchObject({ outcome: "blocked", why });
  });

  test("a required queue and a branch that's behind stop only a direct merge", () => {
    for (const [rule, why] of [
      [{ upToDate: false, queue: true }, "queue_required"],
      [{ upToDate: true, queue: false }, "behind"],
    ] as const) {
      const parts = { rules: known({ ...rule, requiredChecks: [] }), behindBase: known(true) };
      expect(decide(parts)).toMatchObject({ outcome: "blocked", why });
      expect(decide(parts, 60, "queue")).toMatchObject({ outcome: "ready" });
    }
  });
});

describe("which checks count", () => {
  test("a required check that never reported waits, and merges once it passes", () => {
    const build = hostCheck("build", "passed");
    expect(decide({ checks: known([build]), rules: rules(["build", "lint"]) })).toMatchObject({
      outcome: "pending",
      waitingFor: ["lint"],
    });
    const checks = known([build, hostCheck("lint", "passed")]);
    expect(decide({ checks, rules: rules(["build", "lint"]) })).toMatchObject({ outcome: "ready" });
  });

  for (const state of ["queued", "running", "unknown"] as const)
    test(`a check that is ${state} doesn't merge`, () => {
      const checks = known([hostCheck("build", "passed"), hostCheck("lint", state)]);
      for (const required of [[], ["lint"]])
        expect(decide({ checks, rules: rules(required) }).outcome).toBe("pending");
    });

  test("a workflow that didn't start waits ten minutes, then Paws names it", () => {
    const parts = { missingRuns: known([".github/workflows/ci.yml"]) };
    const early = decide(parts, 9);
    expect(early).toMatchObject({ outcome: "pending" });
    const late = decide(parts, 11);
    expect(late).toMatchObject({
      outcome: "pending",
      message: expect.stringContaining("started no pull_request run of .github/workflows/ci.yml"),
    });
  });

  test("a change without checks merges only after five minutes", () => {
    expect(decide({ checks: known([]) }, 4).outcome).toBe("pending");
    expect(decide({ checks: known([]) }, 6).outcome).toBe("ready");
  });
});

describe("open threads", () => {
  const own = known([{ author: { login: "paws[bot]", bot: true }, body: "Tests ran." }]);
  const person = known([...own.value, { author: { login: "ada", bot: false }, body: "Why?" }]);
  const withThread = (comments: OpenThread["comments"]) =>
    withoutOwnThreads(
      changeState({ openThreads: known([thread(comments)]) }),
      ({ author }) => author === "paws[bot]",
    );

  test("only a thread with nothing but Paws' own comments lets a change merge", () => {
    for (const [comments, outcome] of [
      [own, "ready"],
      [person, "pending"],
      [known([]), "pending"],
      [unread, "pending"],
    ] as const)
      expect(decide(withThread(comments)).outcome).toBe(outcome);
  });
});

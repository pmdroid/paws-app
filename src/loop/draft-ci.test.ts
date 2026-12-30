import { parseRepositoryConfig, resolveRepositoryMergeSettings } from "../repository-config";
import { test, expect } from "bun:test";
import { DraftCiTimeout } from "../closeout-spec";
import { draftResult, waitForDraft } from "./draft-ci";
import { readyPolicy, lastReviewActivity, readyAfter } from "./pull-request-ready";
import { createCiHost, hostCheck } from "../../test/ci-host";

const mapping = { id: "test", ci: "Unit *" };
test("only complete, successful jobs pass a CI command", () => {
  const passed = hostCheck("Unit A", "passed");
  for (const checks of [
    [],
    [hostCheck("Unit A", "passed", { workflowEvent: "push" })],
    [hostCheck("Paws", "passed")],
    [passed, hostCheck("Unit B", "skipped")],
    [hostCheck("Unit A", "failed", { cancelled: true })],
    [hostCheck("Unit A", "running")],
  ]) {
    expect(draftResult(mapping, checks)).toBeNull();
  }
  expect(draftResult({ ...mapping, ci: "*" }, [hostCheck("Paws", "passed")])).toBeNull();
  expect(draftResult(mapping, [passed])).toMatchObject({
    id: "test",
    checks: [{ conclusion: "success" }],
  });
  expect(draftResult(mapping, [passed, hostCheck("Unit B", "failed")])?.checks[1]?.conclusion).toBe(
    "failure",
  );
});
test("ready preferences distinguish acceptance, quiet green CI and manual review", () => {
  expect(readyAfter({ mode: "never", minutes: 10 }, true, 0)).toBe(Infinity);
  expect(readyAfter({ mode: "checks_passed", minutes: 10 }, false, 0)).toBe(0);
  expect(readyAfter({ mode: "green_and_quiet", minutes: 10 }, false, 10)).toBe(Infinity);
  expect(readyAfter({ mode: "green_and_quiet", minutes: 10 }, true, 10)).toBe(600010);
});
test("the same draft follows fixes and only the current head can satisfy Closeout", async () => {
  const { host, remote, repository } = createCiHost();
  const branch = "paws/ci",
    head = "a".repeat(40);
  remote.branches.set(branch, head);
  const open = () =>
    host.changes.open({
      repository,
      branch,
      base: "main",
      title: "Test",
      body: "",
      expectedHead: head,
      draft: true,
    });
  const result = await open();
  if (result.outcome !== "opened") throw new Error(result.outcome);
  expect(result.change.draft).toBe(true);
  expect((await open()).outcome).toBe("found");
  const change = result.change.ref;
  const input = {
    host,
    change,
    head,
    mappings: [mapping],
    call: {},
    now: () => 1,
    wait: async () => {},
    assertCurrent: async () => {},
    maxWaitMs: 0,
  };
  remote.checks = [{ name: "Unit tests", state: "success" }];
  expect((await waitForDraft(input)).get("test")?.checks[0]?.conclusion).toBe("success");
  remote.branches.set(branch, "b".repeat(40));
  await expect(waitForDraft(input)).rejects.toBeInstanceOf(DraftCiTimeout);
  expect(await host.changes.markReady(change)).toMatchObject({ value: "ready" });
  expect(await host.changes.markReady(change)).toMatchObject({ value: "ready" });
  expect(remote.changes).toHaveLength(1);
});

test("repositories without drafts open a normal PR and the quiet period tracks people, configured review apps and pushes", async () => {
  const { host, remote, repository } = createCiHost();
  remote.noDrafts = true;
  const branch = "paws/quiet",
    head = "a".repeat(40);
  remote.branches.set(branch, head);
  const result = await host.changes.open({
    repository,
    branch,
    base: "main",
    title: "Test",
    body: "",
    expectedHead: head,
    draft: true,
  });
  if (result.outcome !== "opened") throw new Error(result.outcome);
  expect(result.change.draft).toBe(false);
  const change = result.change.ref;
  const config = { ignoreCommentBots: ["ignored"], reviewApps: ["review", "ignored"] };
  const activity = (pushed: number) => lastReviewActivity(host, change, {}, "paws", config, pushed);
  const entries = ["person", "review[bot]", "unlisted[bot]", "ignored[bot]", "paws[bot]"].map(
    (login, i) => ({
      id: String(i),
      kind: "review" as const,
      author: { login, bot: i > 0 },
      body: "Feedback",
      url: "",
      createdAt: i + 1,
    }),
  );
  remote.comments.set(change.number, entries);
  expect(await activity(0)).toBe(2);
  expect(await activity(10)).toBe(10);
  config.reviewApps = [];
  expect(await activity(0)).toBe(1);
});

test("draft readiness uses the trusted repository policy and defaults to ten quiet minutes", () => {
  const defaults = { mode: "green_and_quiet", minutes: 10 } as const;
  const resolve = (value: string) => {
    const file = parseRepositoryConfig("version: 1\nmerge: " + value);
    expect(file.error).toBeUndefined();
    return readyPolicy(resolveRepositoryMergeSettings(file).readyForReview);
  };
  expect(resolve("{}")).toEqual(defaults);
  expect(readyPolicy(undefined)).toEqual(defaults);
  expect(resolve("{ready_for_review: {mode: never}}").mode).toBe("never");
  expect(resolve("{ready_for_review: {mode: checks_passed}}").mode).toBe("checks_passed");
  expect(resolve("{ready_for_review: {mode: green_and_quiet}}")).toEqual({
    mode: "green_and_quiet",
    minutes: 10,
  });
  expect(resolve("{ready_for_review: {mode: green_and_quiet, quiet_minutes: 7}}")).toEqual({
    mode: "green_and_quiet",
    minutes: 7,
  });
  for (const value of [
    "mode: typo",
    "mode: never, quiet_minutes: 3",
    "mode: green_and_quiet, quiet_minutes: 0",
    "mode: green_and_quiet, quiet_minutes: 121",
    "mode: green_and_quiet, quiet_minutes: 1.5",
  ]) {
    expect(
      parseRepositoryConfig("version: 1\nmerge:\n  ready_for_review: {" + value + "}").error,
    ).toContain("ready_for_review");
  }
});

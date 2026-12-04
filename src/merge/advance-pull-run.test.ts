import { afterEach, expect, test } from "bun:test";
import { getWorkItem } from "../db";
import { fakeWorkflowCheck, type FakeWorkflows } from "../github";
import { mergeHarnessPg, type MergeHarnessPg } from "./advance-harness";
import { tempStore } from "../../test/pglite";

let harness: MergeHarnessPg | undefined;

afterEach(async () => {
  await harness?.cleanup();
  harness = undefined;
});

const path = ".github/workflows/ci.yml";
const name = "lint, format, types, test, dashboard build";
const push = fakeWorkflowCheck(name, "push", "SUCCESS");
const pull = (conclusion: string) => fakeWorkflowCheck(name, "pull_request", conclusion);

async function start(
  on = "on:\n  push:\n  pull_request:\n",
  runs = [{ path, status: "in_progress", conclusion: null }] as NonNullable<FakeWorkflows["runs"]>,
) {
  harness = await mergeHarnessPg(await tempStore());
  harness.state.required = [name];
  harness.state.workflows = { files: { [path]: on }, runs };
  await harness.addItem("ENG-1");
  return harness;
}

test("a paws-ci push success waits for the pull_request run, then merges on its success", async () => {
  const h = await start();
  h.state.ci = () => [push];
  const waiting = { kind: "wait", reason: "ci", message: `Waiting for checks: ${name}.` };
  expect(await h.pass("ENG-1")).toMatchObject(waiting);
  expect(h.github.merged).toEqual([]);
  expect((await getWorkItem(h.db, "ENG-1"))?.state).toBe("merge_queue");
  h.state.ci = () => [push, pull("SUCCESS")];
  expect(await h.pass("ENG-1")).toMatchObject(waiting);
  h.state.workflows.runs = [{ path, status: "completed", conclusion: "success" }];
  expect(await h.pass("ENG-1")).toEqual({ kind: "merged" });
});

test("a failed pull_request run takes the CI-failed path", async () => {
  const h = await start(undefined, [{ path, status: "completed", conclusion: "failure" }]);
  h.state.ci = () => [push, pull("SUCCESS")];
  expect(await h.pass("ENG-1")).toEqual({ kind: "returned" });
  expect(h.github.merged).toEqual([]);
});

test("a newer failed push run blocks the merge even when the pull_request run passed", async () => {
  const h = await start(undefined, [
    { path, status: "completed", conclusion: "success", event: "pull_request", id: 2 },
    { path, status: "completed", conclusion: "failure", event: "push", id: 3 },
  ]);
  h.state.ci = () => [pull("SUCCESS"), fakeWorkflowCheck(name, "push", "FAILURE", 3)];
  expect(await h.pass("ENG-1")).toEqual({ kind: "returned" });
  expect(h.github.merged).toEqual([]);
});

test("no pull_request run after ten minutes asks instead of merging", async () => {
  const h = await start(undefined, []);
  h.state.ci = () => [push];
  expect(await h.pass("ENG-1")).toMatchObject({ kind: "wait", reason: "ci", ask: true });
  expect(h.github.merged).toEqual([]);
});

test("a workflow without a pull_request trigger merges on the push run as today", async () => {
  const h = await start("on:\n  push:\n");
  h.state.ci = () => [push];
  expect(await h.pass("ENG-1")).toEqual({ kind: "merged" });
});

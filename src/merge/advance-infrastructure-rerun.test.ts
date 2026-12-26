import { afterEach, describe, expect, test } from "bun:test";
import { JOB_KIND } from "../core";
import { getWorkItem, listCiReruns, listJobs } from "../db";
import { setJournalSink } from "../journal";
import { mergeHarnessPg, type MergeHarnessPg } from "../../test/merge/advance-harness";
import { tempStore } from "../../test/pglite";

let harness: MergeHarnessPg | undefined;
let restoreJournal: (() => void) | undefined;

afterEach(async () => {
  restoreJournal?.();
  await harness?.cleanup();
  harness = undefined;
});

const failedCheck = (name: string, detailsUrl: string) => ({
  name,
  conclusion: "FAILURE",
  detailsUrl,
  checkSuite: { app: { slug: "github-actions" } },
});

const runJob = (head: string, failing: string, conclusion = "failure") => ({
  head_sha: head,
  status: "completed",
  conclusion,
  steps: [
    { name: "Set up job", conclusion: "success" },
    { name: failing, conclusion },
    { name: "Run actions/upload-artifact", conclusion: "success" },
    { name: "Complete job", conclusion: "success" },
  ],
});

async function start(failing: string[], options: { jobHead?: string; runUrl?: true } = {}) {
  const h = await mergeHarnessPg(await tempStore(), {});
  harness = h;
  const item = await h.addItem("ENG-1");
  const head = options.jobHead ?? item.accepted;
  const url = (i: number) =>
    `https://github.com/acme/app/actions/runs/900${options.runUrl ? "" : `/job/${i}`}`;
  h.state.ci = () => failing.map((_, i) => failedCheck(`test (${i})`, url(i)));
  h.state.runJobs = (run) => (run === 900 ? failing.map((step) => runJob(head, step)) : undefined);
  return { h, item };
}

async function resumes(h: MergeHarnessPg) {
  return (await listJobs(h.db)).filter((job) => job.queue === JOB_KIND.resume);
}

describe("advanceMerge on CI that failed on infrastructure", () => {
  test("re-runs the failed jobs twice on the same head without the agent, then restarts it", async () => {
    const lines: string[] = [];
    restoreJournal = setJournalSink((line) => lines.push(line));
    const { h, item } = await start(["Initialize containers", "Initialize containers"]);
    const head = item.accepted.slice(0, 7);
    for (const attempt of [1, 2]) {
      expect(await h.pass("ENG-1")).toMatchObject({ kind: "wait", reason: "ci" });
      expect(h.state.ciReruns).toHaveLength(attempt);
      expect(await resumes(h)).toEqual([]);
    }
    expect(await listCiReruns(h.db, "ENG-1")).toMatchObject([
      { head: item.accepted, source: "infrastructure", runIds: [900] },
      { head: item.accepted, source: "infrastructure", runIds: [900] },
    ]);
    expect(
      lines.filter((line) =>
        line.includes(`item ENG-1 CI re-run for infrastructure failure on ${head}`),
      ),
    ).toHaveLength(2);
    expect(h.bodies("status")).toContain(`Re-ran CI jobs that failed while setting up on ${head}.`);
    expect((await getWorkItem(h.db, "ENG-1"))?.state).toBe("merge_queue");

    expect(await h.pass("ENG-1")).toEqual({ kind: "returned" });
    expect(h.state.ciReruns).toHaveLength(2);
    expect(await resumes(h)).toHaveLength(1);
  });

  test("a failed check that links to its workflow run is classified from the run's jobs", async () => {
    const { h } = await start(["Initialize containers"], { runUrl: true });
    expect(await h.pass("ENG-1")).toMatchObject({ kind: "wait", reason: "ci" });
    expect(h.state.ciReruns).toEqual(["/repos/acme/app/actions/runs/900/rerun-failed-jobs"]);
  });

  for (const [name, failing, options] of [
    ["a real test failure", ["Run bun test"], {}],
    [
      "a mix of a real and an infrastructure failure",
      ["Initialize containers", "Run bun test"],
      {},
    ],
    ["jobs from another head", ["Initialize containers"], { jobHead: "f".repeat(40) }],
  ] as const)
    test(`${name} restarts the agent with no re-run`, async () => {
      const { h } = await start([...failing], options);
      expect(await h.pass("ENG-1")).toEqual({ kind: "returned" });
      expect(h.state.ciReruns).toEqual([]);
      expect(await resumes(h)).toHaveLength(1);
    });
});

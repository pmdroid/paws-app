import { afterEach, describe, expect, test } from "bun:test";
import { JOB_KIND } from "../core";
import { getWorkItem, listCiReruns, listJobs } from "../db";
import { setJournalSink } from "../journal";
import { mergeHarnessPg, type MergeHarnessPg } from "./advance-harness";
import { tempStore } from "../../test/pglite";

let harness: MergeHarnessPg | undefined;
let restoreJournal: (() => void) | undefined;

afterEach(async () => {
  restoreJournal?.();
  await harness?.cleanup();
  harness = undefined;
});

const failedJob = (name: string, databaseId: number) => ({
  name,
  conclusion: "FAILURE",
  detailsUrl: `https://github.com/acme/app/actions/runs/900/job/${databaseId}`,
  databaseId,
  checkSuite: { app: { slug: "github-actions" } },
});

const steps = (failing: string) => [
  { name: "Set up job", conclusion: "success" },
  { name: failing, conclusion: "failure" },
];

async function start(failing: Record<number, string>) {
  const h = await mergeHarnessPg(await tempStore(), {});
  harness = h;
  for (const [id, step] of Object.entries(failing)) h.state.jobSteps.set(Number(id), steps(step));
  h.state.ci = () => Object.keys(failing).map((id) => failedJob(`test (${id})`, Number(id)));
  return h;
}

async function resumes(h: MergeHarnessPg) {
  return (await listJobs(h.db)).filter((job) => job.queue === JOB_KIND.resume);
}

describe("advanceMerge on CI that failed on infrastructure", () => {
  test("re-runs the failed jobs twice on the same head without the agent, then restarts it", async () => {
    const h = await start({ 11: "Initialize containers", 12: "Initialize containers" });
    const lines: string[] = [];
    restoreJournal = setJournalSink((line) => lines.push(line));
    const item = await h.addItem("ENG-1");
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

  for (const [name, failing] of [
    ["a real test failure", { 11: "Run bun test" }],
    [
      "a mix of a real and an infrastructure failure",
      { 11: "Initialize containers", 12: "Run bun test" },
    ],
  ] as const)
    test(`${name} restarts the agent with no re-run`, async () => {
      const h = await start(failing);
      await h.addItem("ENG-1");
      expect(await h.pass("ENG-1")).toEqual({ kind: "returned" });
      expect(h.state.ciReruns).toEqual([]);
      expect(await resumes(h)).toHaveLength(1);
    });
});

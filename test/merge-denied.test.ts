import { afterEach, describe, expect, test } from "bun:test";
import { JOB_KIND } from "../src/core";
import { emitJobReady, getWorkItem, listJobs, mergeCallInFlight } from "../src/db";
import { questionEffects } from "../src/loop";
import { answerSteps, findOpenQuestion } from "../src/questions";
import { mergeHarnessPg, pendingCi, type MergeHarnessPg } from "../src/merge/advance-harness";
import { tempStore } from "./pglite";
import { RETRY_MERGE } from "../src/merge";

const REFUSED = "At least 1 approving review is required by reviewers with write access.";

let harness: MergeHarnessPg | undefined;

afterEach(async () => {
  await harness?.cleanup();
  harness = undefined;
});

function refuse(h: MergeHarnessPg): void {
  h.state.mergeDenial = async () => ({
    status: 405,
    body: { message: "Repository rule violations found", errors: [{ message: REFUSED }] },
  });
}

let replies = 0;

async function reply(h: MergeHarnessPg, id: string, body: string): Promise<void> {
  const now = h.clock.now();
  const message = {
    sessionId: `ses-${id}`,
    deliveryId: `reply:${++replies}`,
    body,
    answeredBy: "acme-dev",
    now,
  };
  const effects = questionEffects(h.db, { now });
  await h.db.transaction((q) => answerSteps(q, message, effects));
  emitJobReady(h.db);
}

async function mergeJob(h: MergeHarnessPg, id: string): Promise<Record<string, unknown>> {
  const job = (await listJobs(h.db)).find(
    (row) =>
      row.queue === JOB_KIND.merge &&
      row.status === "pending" &&
      (row.payload as { itemId?: unknown }).itemId === id,
  );
  expect(job).toBeDefined();
  return job!.payload as Record<string, unknown>;
}

async function agentJobs(h: MergeHarnessPg) {
  return (await listJobs(h.db)).filter(
    (job) => job.queue === JOB_KIND.start || job.queue === JOB_KIND.resume,
  );
}

describe("a merge GitHub refuses", () => {
  test("asks with GitHub's status, reason and Retry merge instead of failing", async () => {
    const h = (harness = await mergeHarnessPg(await tempStore()));
    const item = await h.addItem("ACME-1");
    refuse(h);
    expect(await h.pass(item.id)).toEqual({ kind: "asked" });
    expect((await getWorkItem(h.db, item.id))?.state).toBe("awaiting_input");
    expect(await mergeCallInFlight(h.db, item.id)).toBe(false);
    const question = (await findOpenQuestion(h.db, `ses-${item.id}`))!;
    expect(question.options).toEqual([RETRY_MERGE]);
    expect(question.body).toContain("status 405");
    expect(question.body).toContain("Repository rule violations found");
    expect(question.body).toContain(REFUSED);
    expect(question.body).toContain(`https://github.com/acme/app/pull/${item.pull}`);
    expect(question.body).toContain(item.accepted);
  });

  test("Retry merge queues the accepted head again without an agent, and a 200 merges it", async () => {
    const h = (harness = await mergeHarnessPg(await tempStore()));
    const item = await h.addItem("ACME-2");
    refuse(h);
    await h.pass(item.id);
    await reply(h, item.id, RETRY_MERGE);
    expect((await getWorkItem(h.db, item.id))?.state).toBe("merge_queue");
    expect(await agentJobs(h)).toEqual([]);
    expect((await listJobs(h.db)).filter((job) => job.queue === JOB_KIND.reverify)).toEqual([]);
    h.state.mergeDenial = null;
    expect(await h.pass(item.id, await mergeJob(h, item.id))).toEqual({ kind: "merged" });
    expect(h.github.merged).toHaveLength(1);
  });

  test("a reply with guidance sends the task back to its agent", async () => {
    const h = (harness = await mergeHarnessPg(await tempStore()));
    const item = await h.addItem("ACME-3");
    refuse(h);
    await h.pass(item.id);
    await reply(h, item.id, "Squash merges are off; enable them in the repository settings first.");
    expect((await agentJobs(h)).map((job) => job.queue)).toEqual([JOB_KIND.resume]);
  });

  test("the third refusal of the same head fails the item with GitHub's reason", async () => {
    const h = (harness = await mergeHarnessPg(await tempStore()));
    const item = await h.addItem("ACME-4");
    refuse(h);
    expect(await h.pass(item.id)).toEqual({ kind: "asked" });
    await reply(h, item.id, "retry");
    expect(await h.pass(item.id, await mergeJob(h, item.id))).toEqual({ kind: "asked" });
    await reply(h, item.id, RETRY_MERGE);
    const failed = await h.pass(item.id, await mergeJob(h, item.id));
    expect(failed).toMatchObject({ kind: "failed", reason: "merge" });
    expect((failed as { message: string }).message).toContain("status 405");
    expect((failed as { message: string }).message).toContain(REFUSED);
    expect(h.github.merged).toEqual([]);
  });

  test("a refusal because the branch is behind main rebases it without asking", async () => {
    const h = (harness = await mergeHarnessPg(await tempStore(), {
      settings: { mainMoved: "ci" },
    }));
    const item = await h.addItem("ACME-5");
    let refusals = 0;
    h.state.mergeDenial = async () => (
      refusals++,
      {
        status: 405,
        body: { message: "Head branch was modified. Review and try the merge again." },
      }
    );
    h.state.onPullRead = async () => {
      h.state.onPullRead = async () => {};
      await h.moveMain("other.txt", "merged first\n");
      h.state.mergeState = "behind";
    };
    expect(await h.pass(item.id)).toMatchObject({ kind: "wait", reason: "ci" });
    expect(refusals).toBe(1);
    h.state.mergeDenial = null;
    expect(await findOpenQuestion(h.db, `ses-${item.id}`)).toBeNull();
    expect((await getWorkItem(h.db, item.id))?.state).toBe("merge_queue");
    h.state.mergeState = null;
    expect(await h.pass(item.id)).toMatchObject({ kind: "wait", reason: "ci" });
    expect(await h.remoteHead(item.id)).not.toBe(item.accepted);
    expect(await h.pass(item.id)).toEqual({ kind: "merged" });
    expect(await agentJobs(h)).toEqual([]);
  });

  test("a required check that is still queued waits for CI on the same head, then merges without asking", async () => {
    const h = (harness = await mergeHarnessPg(await tempStore()));
    const item = await h.addItem("ACME-7");
    h.state.mergeDenial = async () => {
      h.state.mergeDenial = null;
      h.state.ci = pendingCi;
      return {
        status: 405,
        body: {
          message: "Repository rule violations found",
          errors: [{ message: 'Required status check "lint, format, types, test" is queued.' }],
        },
      };
    };
    expect(await h.pass(item.id)).toMatchObject({
      kind: "wait",
      reason: "ci",
      head: item.accepted,
    });
    expect((await getWorkItem(h.db, item.id))?.state).toBe("merge_queue");
    expect(await h.pass(item.id)).toMatchObject({ kind: "wait", reason: "ci" });
    h.state.ci = () => undefined;
    expect(await h.pass(item.id)).toEqual({ kind: "merged" });
    expect(h.github.merged.map((merge) => merge.expectedHeadSha)).toEqual([item.accepted]);
    expect(await findOpenQuestion(h.db, `ses-${item.id}`)).toBeNull();
    expect(await agentJobs(h)).toEqual([]);
  });

  test("a required check that is failing still asks with Retry merge", async () => {
    const h = (harness = await mergeHarnessPg(await tempStore()));
    const item = await h.addItem("ACME-8");
    h.state.mergeDenial = async () => ({
      status: 405,
      body: {
        message: "Repository rule violations found",
        errors: [{ message: 'Required status check "lint, format, types, test" is failing.' }],
      },
    });
    expect(await h.pass(item.id)).toEqual({ kind: "asked" });
    const question = (await findOpenQuestion(h.db, `ses-${item.id}`))!;
    expect(question.options).toEqual([RETRY_MERGE]);
    expect(question.body).toContain("is failing");
  });

  test("a 403 keeps failing the item", async () => {
    const h = (harness = await mergeHarnessPg(await tempStore()));
    const item = await h.addItem("ACME-6");
    h.state.mergeDenial = async () => ({
      status: 403,
      body: { message: "Resource not accessible by integration" },
    });
    expect(await h.pass(item.id)).toMatchObject({ kind: "failed", reason: "merge" });
    expect(await findOpenQuestion(h.db, `ses-${item.id}`)).toBeNull();
  });

  test("a pull request GitHub reports as conflicting goes back to rebase without a merge call", async () => {
    const h = (harness = await mergeHarnessPg(await tempStore()));
    const item = await h.addItem("ACME-9");
    let calls = 0;
    h.state.mergeDenial = async () => (calls++, null);
    h.state.lazyMergeable.set(item.pull, 2);
    h.state.mergeState = "dirty";
    expect(await h.pass(item.id)).toEqual({ kind: "returned" });
    expect(calls).toBe(0);
    expect(h.github.merged).toEqual([]);
    expect(await findOpenQuestion(h.db, `ses-${item.id}`)).toBeNull();
    expect((await agentJobs(h)).map((job) => job.queue)).toEqual([JOB_KIND.resume]);
  });

  test("a refusal for merge conflicts goes back to rebase once without asking", async () => {
    const h = (harness = await mergeHarnessPg(await tempStore()));
    const item = await h.addItem("ACME-10");
    h.state.mergeDenial = async () => ({
      status: 405,
      body: { message: "Pull Request has merge conflicts" },
    });
    expect(await h.pass(item.id)).toEqual({ kind: "returned" });
    expect(await findOpenQuestion(h.db, `ses-${item.id}`)).toBeNull();
    expect((await agentJobs(h)).map((job) => job.queue)).toEqual([JOB_KIND.resume]);
  });

  function baseModified(h: MergeHarnessPg, times: number): () => number {
    let calls = 0;
    h.state.mergeDenial = async () =>
      ++calls > times
        ? null
        : {
            status: 405,
            body: { message: "Base branch was modified. Review and try the merge again." },
          };
    return () => calls;
  }

  test("a base branch modified twice is sent again after 30 s and merges without asking", async () => {
    const h = (harness = await mergeHarnessPg(await tempStore()));
    const item = await h.addItem("ACME-11");
    const calls = baseModified(h, 2);
    expect(await h.pass(item.id)).toEqual({ kind: "merged" });
    expect(calls()).toBe(3);
    expect(h.state.sleeps.filter((ms) => ms === 30_000)).toHaveLength(2);
    expect(h.github.merged.map((merge) => merge.expectedHeadSha)).toEqual([item.accepted]);
    expect(await findOpenQuestion(h.db, `ses-${item.id}`)).toBeNull();
  });

  test("a base branch modified four times goes back to rebase", async () => {
    const h = (harness = await mergeHarnessPg(await tempStore()));
    const item = await h.addItem("ACME-12");
    const calls = baseModified(h, 4);
    expect(await h.pass(item.id)).toEqual({ kind: "returned" });
    expect(calls()).toBe(4);
    expect(h.github.merged).toEqual([]);
    expect(await findOpenQuestion(h.db, `ses-${item.id}`)).toBeNull();
    expect((await agentJobs(h)).map((job) => job.queue)).toEqual([JOB_KIND.resume]);
  });
});

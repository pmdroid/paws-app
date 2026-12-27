import type { GitHubResponse } from "../src/git";
import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JOB_KIND } from "../src/core";
import {
  JobLoop,
  OutboxDispatcher,
  applyWorkCommand,
  bindWorkItemRepository,
  getWorkItem,
  listOutbox,
} from "../src/db";
import { Orchestrator } from "../src/loop";
import { mergeHarnessPg } from "./merge/advance-harness";
import { findOpenQuestion, getQuestion } from "../src/questions";
import { eq } from "drizzle-orm";
import { tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";
import { forGitHub } from "./github-repository";

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function handMergeSetup(pulls: Record<number, () => GitHubResponse>) {
  const h = await mergeHarnessPg(await tempStore());
  cleanups.push(() => h.cleanup());
  const root = await mkdtemp(join(tmpdir(), "paws-hand-merge-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const jobs = new JobLoop(h.db, h.clock);
  const orchestrator = new Orchestrator({
    store: h.db,
    clock: h.clock,
    jobs,
    outbox: new OutboxDispatcher(h.db, h.clock),
    pawsRoot: root,
    githubForRepository: forGitHub(() => ({
      appId: "1",
      installationId: "2",
      privateKeyPem: "unused",
      tokenProvider: { mode: "token", tokenFor: async () => "fake-token" },
      client: {
        request: async ({ path }) =>
          pulls[Number(path.split("/").pop())]?.() ?? { status: 404, body: {} },
      },
    })),
  });
  cleanups.push(() => orchestrator.shutdown());
  h.state.mergeDenial = async () => ({
    status: 405,
    body: { message: "Repository rule violations found" },
  });
  const ask = async (id: string) => {
    const item = await h.addItem(id);
    await seed(h.db, (q) =>
      q.orm
        .update(q.t.workItem)
        .set({
          linearIssueId: null,
          issueProvider: "tracker",
          issueInstance: "main",
          issueExternalId: `issue-${id}`,
          issueKey: id,
        })
        .where(eq(q.t.workItem.id, id)),
    );
    await bindWorkItemRepository(h.db, id, { owner: "acme", repo: "app", remoteUrl: "unused" });
    expect(await h.pass(id)).toEqual({ kind: "asked" });
    return { item, question: (await findOpenQuestion(h.db, `ses-${id}`))! };
  };
  const settle = async (itemId: string) => {
    while ((await getWorkItem(h.db, itemId))?.state === "merge_queue")
      if (!(await jobs.tick([JOB_KIND.merge]))) break;
    return (await getWorkItem(h.db, itemId))?.state;
  };
  return { h, orchestrator, ask, settle };
}

const base = { ref: "main", repo: { full_name: "acme/app" } };
const mergedPull = (number: number) => ({
  status: 200,
  body: {
    merged: true,
    merge_commit_sha: "f".repeat(40),
    html_url: `https://github.com/acme/app/pull/${number}`,
    base,
  },
});

test("the sweep finishes a hand-merged item, skips a failed read and leaves a closed pull request", async () => {
  const pulls: Record<number, () => GitHubResponse> = {
    1: () => {
      throw new Error("GitHub is down");
    },
    2: () => mergedPull(2),
    3: () => ({ status: 200, body: { state: "closed", merged: false, base } }),
  };
  const { h, orchestrator, ask, settle } = await handMergeSetup(pulls);
  const asked = [];
  for (const id of ["ACME-1", "ACME-2", "ACME-3"]) asked.push(await ask(id));
  const [failing, merged, closed] = asked as [
    (typeof asked)[0],
    (typeof asked)[0],
    (typeof asked)[0],
  ];
  expect(await orchestrator.sweepHandMerges()).toEqual([merged.item.id]);
  expect(await settle(merged.item.id)).toBe("merged");
  expect(await getQuestion(h.db, merged.question.id)).toMatchObject({
    status: "answered",
    answer: "The pull request was merged on GitHub.",
  });
  const outbox = await listOutbox(h.db);
  const payload = (row: (typeof outbox)[0]) =>
    row.payload as { body?: string; update?: { status?: string } };
  expect(outbox.some((row) => String(payload(row).body).startsWith("Merged #"))).toBe(true);
  expect(outbox.some((row) => row.op === "status" && payload(row).update?.status === "done")).toBe(
    true,
  );
  expect(h.github.merged).toEqual([]);
  for (const { item, question } of [failing, closed]) {
    expect((await getWorkItem(h.db, item.id))?.state).toBe("awaiting_input");
    expect((await findOpenQuestion(h.db, `ses-${item.id}`))?.id).toBe(question.id);
  }
});

test("the merge job finishes from the sweep's saved merge when its own GitHub read fails", async () => {
  let reads = 0;
  const { h, orchestrator, ask, settle } = await handMergeSetup({
    1: () => {
      reads += 1;
      if (reads > 1) return { status: 503, body: {} };
      return mergedPull(1);
    },
  });
  const { item } = await ask("ACME-1");
  expect(await orchestrator.sweepHandMerges()).toEqual([item.id]);
  expect(await settle(item.id)).toBe("merged");
  expect(await findOpenQuestion(h.db, `ses-${item.id}`)).toBeNull();
  expect(h.github.merged).toEqual([]);
});

test("a Stop after the sweep re-entered the item still finishes it as merged", async () => {
  const { h, orchestrator, ask, settle } = await handMergeSetup({ 1: () => mergedPull(1) });
  const { item } = await ask("ACME-1");
  expect(await orchestrator.sweepHandMerges()).toEqual([item.id]);
  const stop = {
    type: "stop",
    itemId: item.id,
    source: "linear",
    requestedAt: h.clock.now(),
  } as const;
  expect(await applyWorkCommand(h.db, stop)).toEqual({ applied: false });
  expect(await settle(item.id)).toBe("merged");
});

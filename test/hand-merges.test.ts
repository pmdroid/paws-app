import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JOB_KIND } from "../src/core";
import {
  JobLoop,
  OutboxDispatcher,
  bindWorkItemRepository,
  getWorkItem,
  listJobs,
  listOutbox,
} from "../src/db";
import type { GitHubResponse } from "../src/github";
import { Orchestrator } from "../src/loop";
import { mergeHarnessPg } from "../src/merge/advance-harness";
import { findOpenQuestion, getQuestion } from "../src/questions";
import { tempStore } from "./pglite";

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function fixture(pulls: Record<number, () => GitHubResponse>) {
  const h = await mergeHarnessPg(await tempStore());
  cleanups.push(() => h.cleanup());
  const root = await mkdtemp(join(tmpdir(), "paws-hand-merge-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const orchestrator = new Orchestrator({
    store: h.db,
    clock: h.clock,
    jobs: new JobLoop(h.db, h.clock),
    outbox: new OutboxDispatcher(h.db, h.clock),
    pawsRoot: root,
    githubForRepository: () => ({
      appId: "1",
      installationId: "2",
      privateKeyPem: "unused",
      tokenProvider: { mode: "token", tokenFor: async () => "fake-token" },
      client: {
        request: async ({ path }) => pulls[Number(path.split("/").pop())]!(),
      },
    }),
  });
  cleanups.push(() => orchestrator.shutdown());
  h.state.mergeDenial = async () => ({
    status: 405,
    body: { message: "Repository rule violations found" },
  });
  const ask = async (id: string) => {
    const item = await h.addItem(id);
    await bindWorkItemRepository(h.db, id, { owner: "acme", repo: "app", remoteUrl: "unused" });
    expect(await h.pass(id)).toEqual({ kind: "asked" });
    return { item, question: (await findOpenQuestion(h.db, `ses-${id}`))! };
  };
  return { h, orchestrator, ask };
}

const merged = (number: number): GitHubResponse => ({
  status: 200,
  body: {
    merged: true,
    merge_commit_sha: "f".repeat(40),
    html_url: `https://github.com/acme/app/pull/${number}`,
    base: { ref: "main", repo: { full_name: "acme/app" } },
  },
});

test("a pull request merged by hand while its item asks ends the item merged after one sweep", async () => {
  const { h, orchestrator, ask } = await fixture({
    1: () => {
      throw new Error("GitHub is down");
    },
    2: () => merged(2),
  });
  const failing = await ask("ACME-1");
  const { item, question } = await ask("ACME-2");
  expect(await orchestrator.sweepHandMerges()).toEqual([item.id]);
  expect((await getWorkItem(h.db, failing.item.id))?.state).toBe("awaiting_input");
  expect(await findOpenQuestion(h.db, `ses-${failing.item.id}`)).not.toBeNull();
  expect(await getQuestion(h.db, question.id)).toMatchObject({
    status: "answered",
    answer: "The pull request was merged on GitHub.",
  });
  const job = (await listJobs(h.db)).find(
    (row) =>
      row.queue === JOB_KIND.merge &&
      row.status === "pending" &&
      (row.payload as { itemId?: string }).itemId === item.id,
  )!;
  h.state.handMerged.set(item.pull, "f".repeat(40));
  expect(await h.pass(item.id, job.payload as Record<string, unknown>)).toEqual({ kind: "merged" });
  await h.pass(item.id);
  expect((await getWorkItem(h.db, item.id))?.state).toBe("merged");
  expect(
    (await listOutbox(h.db)).some(
      (row) =>
        row.op === "activity" &&
        String((row.payload as { body?: string }).body).startsWith(`Merged #${item.pull} `),
    ),
  ).toBe(true);
  expect(h.github.merged).toEqual([]);
});

test("a pull request closed without merging leaves the item and its question unchanged", async () => {
  const { h, orchestrator, ask } = await fixture({
    1: () => ({
      status: 200,
      body: {
        state: "closed",
        merged: false,
        base: { ref: "main", repo: { full_name: "acme/app" } },
      },
    }),
  });
  const { item, question } = await ask("ACME-3");
  expect(await orchestrator.sweepHandMerges()).toEqual([]);
  expect((await getWorkItem(h.db, item.id))?.state).toBe("awaiting_input");
  expect((await findOpenQuestion(h.db, `ses-${item.id}`))?.id).toBe(question.id);
});

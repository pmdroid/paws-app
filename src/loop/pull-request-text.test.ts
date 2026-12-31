import { boundGitHubHost, fakePull, type GitHubBinding } from "../../test/github-fixture";
import { afterEach, expect, test } from "bun:test";
import { JOB_KIND, publishedPullRequestBody } from "../core";
import {
  enqueueJob,
  getPullRequestDraft,
  getPullRequestText,
  recordItemPullRequest,
  savePullRequestDraft,
  savePullRequestText,
} from "../db";
import { applyPullRequestDraft } from "./pull-request-text";
import { tempStore } from "../../test/pglite";
import { waitFor } from "../../test/wait-for";
import { insertSavedWork } from "../../test/saved-work-item";

const closeStores: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closeStores.splice(0)) await close();
});

const EVIDENCE = "## Closeout\n\nAll checks passed at 474f2d1b.";

async function fixture(
  options: {
    pull?: boolean;
    stored?: boolean;
    status?: number;
    patch?: Promise<void>;
    state?: "open" | "closed";
    savedDescription?: string;
    evidence?: string;
  } = {},
) {
  const evidence = options.evidence ?? EVIDENCE;
  const { db, close } = await tempStore();
  closeStores.push(close);
  const { id: itemId } = await insertSavedWork(db, {
    id: "item",
    title: "Grade release races",
    issueKey: "DEP-686",
    set: { state: "running", issueProvider: "linear" },
  });
  const published = publishedPullRequestBody({
    issue: "DEP-686",
    description: "Old",
    evidence,
  });
  if (options.pull !== false)
    await recordItemPullRequest(db, {
      itemId,
      pullNumber: 12,
      pullUrl: null,
      openedAt: 1,
    });
  if (options.pull !== false && options.stored !== false) {
    await savePullRequestText(
      db,
      itemId,
      {
        title: "Grade release races",
        body: publishedPullRequestBody({
          issue: "DEP-686",
          description: "Old",
          evidence,
        }),
        evidence,
      },
      1,
    );
  }
  const requests: { method: string; path: string; body?: unknown }[] = [];
  const github: GitHubBinding = {
    appId: "1",
    installationId: "2",
    privateKeyPem: "unused",
    tokenProvider: { mode: "token", tokenFor: async () => "fake-token" },
    client: {
      async request({ method, path, body }) {
        if (path.endsWith("/git/ref/heads/main"))
          return { status: 200, body: { object: { type: "commit", sha: "0".repeat(40) } } };
        requests.push({ method, path, body });
        const pull = fakePull({
          repository: "acme/monorepo",
          number: 12,
          branch: "paws/DEP-686",
          sha: "474f2d1b",
          state: options.state ?? "open",
          title: "Grade release races",
          body: published,
        });
        if (method === "GET") return { status: 200, body: pull };
        if (options.patch) await options.patch;
        return options.status === 422
          ? { status: 422, body: { message: "Validation Failed" } }
          : { status: 200, body: pull };
      },
    },
  };
  const host = boundGitHubHost(github, {
    gitAccess: async () => ({ state: "refused", message: "unused" }),
    bot: async () => ({ state: "refused", message: "unused" }),
  });
  const status: string[] = [];
  const journal: string[] = [];
  const controller = new AbortController();
  if (options.stored === false)
    await savePullRequestDraft(
      db,
      itemId,
      { title: "x", body: options.savedDescription ?? "Old" },
      1,
    );
  if (options.savedDescription)
    await enqueueJob(db, {
      queue: JOB_KIND.merge,
      payload: { itemId, summary: "## Closeout", head: "474f2d1b" },
      now: 1,
    });
  const apply = async (draft: { title: string; body: string }) => {
    const previous = await getPullRequestDraft(db, itemId);
    await savePullRequestDraft(db, itemId, draft, 2);
    return applyPullRequestDraft({
      store: db,
      itemId,
      issue: "DEP-686",
      draft,
      previous,
      stopped: async () => controller.signal.aborted,
      signal: controller.signal,
      repository: { owner: "acme", repo: "monorepo" },
      host,
      now: 2,
      status: (line) => status.push(line),
      journal: (line) => journal.push(line),
    });
  };
  return { db, itemId, requests, status, journal, apply, controller };
}

const draft = {
  title: "docs(skills): grade release races and broken contracts as P1 [DEP-686]",
  body: "New description",
};

test("a saved title reaches the open pull request without a push", async () => {
  const f = await fixture();
  expect(await f.apply(draft)).toBe("updated");
  expect(f.requests.map((request) => request.method)).toEqual(["GET", "PATCH"]);
  const patch = f.requests[1];
  expect(patch!.method).toBe("PATCH");
  expect(patch!.path).toBe("/repos/acme/monorepo/pulls/12");
  const sent = patch!.body as { title: string; body: string };
  expect(sent.title).toBe(draft.title);
  expect(sent.body.startsWith("Fixes DEP-686\n\nNew description\n\n")).toBe(true);
  expect(sent.body).toContain(EVIDENCE);
  expect(await getPullRequestText(f.db, f.itemId)).toMatchObject({ title: draft.title });
});

test("a draft update keeps the short Closeout headline and its report link as published", async () => {
  const evidence = [
    "**Closeout: accepted** at `474f2d1b` (base `0a1b2c3d`) · 0 fix attempts · 1 evaluations · normal · [Closeout report](<https://github.com/acme/monorepo/pull/12/artifacts/Paws%20Closeout>)",
    "Credit: reviewed by @ada",
  ].join("\n\n");
  const f = await fixture({ evidence });
  expect(await f.apply(draft)).toBe("updated");
  expect((f.requests[1]!.body as { body: string }).body).toBe(
    publishedPullRequestBody({ issue: "DEP-686", description: draft.body, evidence }),
  );
  expect((await getPullRequestText(f.db, f.itemId))?.evidence).toBe(evidence);
});

test("saving the same title and body again sends nothing", async () => {
  const f = await fixture();
  await f.apply(draft);
  const sent = f.requests.length;
  expect(await f.apply(draft)).toBe("unchanged");
  expect(f.requests).toHaveLength(sent);
});

test("before a pull request exists the draft waits for the pull request to open", async () => {
  const f = await fixture({ pull: false });
  expect(await f.apply(draft)).toBe("no_pull");
  expect(f.requests).toEqual([]);
});

test("a refused update keeps the tool's success and records one status line", async () => {
  const f = await fixture({ status: 422 });
  expect(await f.apply(draft)).toBe("failed");
  expect(f.status).toEqual([
    "Couldn't update the pull request title: GitHub HTTP 422: Validation Failed",
  ]);
  expect(f.journal).toHaveLength(1);
  expect((await getPullRequestText(f.db, f.itemId))?.title).toBe("Grade release races");
});

test("a pull request published before Paws stored its text is updated from GitHub's copy", async () => {
  const f = await fixture({ stored: false });
  expect(await f.apply(draft)).toBe("updated");
  expect(f.requests.map((request) => `${request.method} ${request.path}`)).toEqual([
    "GET /repos/acme/monorepo/pulls/12",
    "PATCH /repos/acme/monorepo/pulls/12",
  ]);
  expect(f.requests[1]!.body).toEqual({
    title: draft.title,
    body: publishedPullRequestBody({
      issue: "DEP-686",
      description: draft.body,
      evidence: EVIDENCE,
    }),
  });
  expect((await getPullRequestText(f.db, f.itemId))?.evidence).toBe(EVIDENCE);
});

test("stopping the run during the update records nothing", async () => {
  const patch = Promise.withResolvers<void>();
  const f = await fixture({ patch: patch.promise });
  const work = f.apply(draft);
  await Bun.sleep(0);
  f.controller.abort();
  patch.resolve();
  expect(await work).toBe("stopped");
  expect(f.status).toEqual([]);
  expect((await getPullRequestText(f.db, f.itemId))?.title).toBe("Grade release races");
});

test("a stopped run sends nothing", async () => {
  const f = await fixture();
  f.controller.abort();
  expect(await f.apply(draft)).toBe("stopped");
  expect(f.requests).toEqual([]);
});

test("a pull request closed on GitHub is left alone", async () => {
  const f = await fixture({ state: "closed" });
  expect(await f.apply(draft)).toBe("no_pull");
  expect(f.requests.map((request) => request.method)).toEqual(["GET"]);
});

test("recovery finds the evidence from the Closeout summary when a later draft was never published", async () => {
  const f = await fixture({ stored: false, savedDescription: "Unpublished description" });
  expect(await f.apply(draft)).toBe("updated");
  expect(f.requests.map((request) => request.method)).toEqual(["GET", "PATCH"]);
  expect((await getPullRequestText(f.db, f.itemId))?.evidence).toBe(EVIDENCE);
});

test("links that arrive while the text is sent stay in the pull request", async () => {
  const patch = Promise.withResolvers<void>();
  const f = await fixture({ patch: patch.promise });
  const applying = f.apply({ title: "New title", body: "New" });
  await waitFor(() => f.requests.some(({ method }) => method === "PATCH"));
  const text = (await getPullRequestText(f.db, f.itemId))!;
  const evidence = `${EVIDENCE}\n\n![Settings](https://files.example/1)`;
  await savePullRequestText(f.db, f.itemId, { ...text, evidence }, 2);
  patch.resolve();
  expect(await applying).toBe("updated");
  const sent = f.requests.filter(({ method }) => method === "PATCH").map(({ body }) => body);
  expect(sent).toHaveLength(2);
  expect(sent[1]).toMatchObject({ body: expect.stringContaining("https://files.example/1") });
  expect((await getPullRequestText(f.db, f.itemId))!.evidence).toBe(evidence);
});

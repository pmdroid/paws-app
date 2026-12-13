import { generateKeyPairSync } from "node:crypto";
import { expect, test } from "bun:test";
import {
  createLiveStatusProvider,
  handleStatusRequest,
  parseIssueDetailResponse,
} from "../src/dashboard";
import { bindWorkItemRepository, insertQueuedItem } from "../src/db";
import { createAppTokenProvider, createFakeCiRuns, type GitHubClient } from "../src/github";
import { setJournalSink } from "../src/journal";
import { acceptGitHubDelivery, createItemCiQueue, recordItemCiDelivery } from "../src/loop";
import { tempStore } from "./pglite";

test("GitHub deliveries expose candidate and PR CI before Closeout", async () => {
  const { db, close } = await tempStore();
  try {
    await insertQueuedItem(db, { id: "eng-1", sessionKey: "ses-1", now: 1 });
    const owner = "acme";
    const repo = "app";
    const full_name = "acme/app";
    await bindWorkItemRepository(db, "eng-1", {
      owner,
      repo,
      remoteUrl: "https://github.com/acme/app.git",
    });
    const head_sha = "a".repeat(40);
    const candidate = {
      id: 7,
      head_sha,
      head_branch: "paws-ci/eng-1",
      head_repository: { full_name },
      check_suite_id: 17,
      event: "push",
      run_attempt: 1,
      status: "completed",
      conclusion: "failure",
      updated_at: "2026-12-04T00:17:00Z",
    };
    const fake = createFakeCiRuns([candidate]);
    const actionsStarted = Promise.withResolvers<void>();
    const finishActions = Promise.withResolvers<void>();
    const listingStarted = Promise.withResolvers<void>();
    const finishListing = Promise.withResolvers<void>();
    let suiteReads = 0;
    let jobReads = 0;
    let logReads = 0;
    const client: GitHubClient = {
      async request(request) {
        if (request.method === "POST") {
          expect(request.body).toEqual({
            repositories: [repo],
            permissions: { actions: "read", metadata: "read" },
          });
          return {
            status: 201,
            body: {
              token: "ghs_fake",
              expires_at: new Date(Date.now() + 600_000).toISOString(),
              repository_selection: "selected",
              repositories: [{ name: repo, full_name }],
              permissions: { actions: "read", metadata: "read" },
            },
          };
        }
        expect(request.token).toBe("ghs_fake");
        const response = fake.respond(request);
        if (response) {
          if (++suiteReads === 1) {
            actionsStarted.resolve();
            await finishActions.promise;
          }
          return response;
        }
        if (request.accept === "text") {
          logReads++;
          return {
            status: 200,
            body: [
              "test/a.test.ts:",
              "    at (test/b.test.ts:9:3)",
              "    at (test/a.test.ts:124:8)",
              "(fail) rejects invalid updates",
            ].join("\n"),
          };
        }
        if (++jobReads === 1) return { status: 503, body: {} };
        if (jobReads === 2) {
          listingStarted.resolve();
          await finishListing.promise;
        }
        return {
          status: 200,
          body: { jobs: [{ id: 99, name: "test (2/6)", conclusion: "failure" }] },
        };
      },
    };
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const credentials = {
      appId: "1",
      installationId: "2",
      privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    };
    const tokenProvider = createAppTokenProvider({
      ...credentials,
      client,
      owner,
      repo,
      access: "read",
    });
    const binding = { ...credentials, client, tokenProvider };
    const recorded: string[] = [];
    const itemCi = createItemCiQueue((event, body) => {
      recorded.push(event);
      return recordItemCiDelivery(db, event, body, () => binding);
    });
    const deliver = (key: string, id: number, event = "check_suite", action = "completed") => {
      const suite = { id, head_sha };
      const payload = JSON.stringify({
        repository: { full_name },
        action,
        ...(event === "check_suite"
          ? { check_suite: suite }
          : { check_run: { head_sha, check_suite: { id } } }),
      });
      return acceptGitHubDelivery(
        db,
        { deliveryId: key, event, payload },
        2,
        undefined,
        undefined,
        itemCi,
      );
    };
    const read = async () => {
      const request = new Request("http://127.0.0.1/api/issues/eng-1");
      const response = await handleStatusRequest(request, {
        provider: createLiveStatusProvider(db),
      });
      const parsed = parseIssueDetailResponse(await response!.json());
      if (!parsed.ok) throw new Error(parsed.error);
      expect(parsed.response.verdicts).toEqual([]);
      return parsed.response.ciRuns;
    };
    expect(await deliver("check-run", 17, "check_run")).toBe(true);
    expect(await deliver("check-run", 17, "check_run")).toBe(false);
    await itemCi.idle();
    expect(recorded).toEqual(["check_run", "check_run"]);
    expect(suiteReads).toBe(0);
    try {
      expect(await deliver("candidate", 17)).toBe(true);
      await actionsStarted.promise;
      expect(await read()).toEqual([]);
    } finally {
      finishActions.resolve();
      await itemCi.idle();
    }
    expect(await read()).toMatchObject([
      { kind: "candidate", status: "completed", failedJobs: [] },
    ]);
    try {
      expect(await deliver("candidate", 17)).toBe(false);
      await listingStarted.promise;
      expect(await deliver("concurrent", 17)).toBe(true);
      expect(jobReads).toBe(2);
    } finally {
      finishListing.resolve();
      await itemCi.idle();
    }
    await deliver("duplicate", 17);
    await itemCi.idle();
    expect(jobReads).toBe(2);
    const tests = [{ name: "rejects invalid updates", location: "test/a.test.ts:124" }];
    expect(await read()).toMatchObject([
      { kind: "candidate", attempt: 1, failedJobs: [{ name: "test (2/6)", tests }] },
    ]);
    expect(logReads).toBe(1);
    const started = "2026-12-04T00:18:00Z";
    Object.assign(candidate, {
      run_attempt: 2,
      status: "in_progress",
      conclusion: null,
      run_started_at: started,
      updated_at: "2026-12-04T00:18:30Z",
    });
    await deliver("rerun", 17, "check_suite", "in_progress");
    const pull = {
      ...candidate,
      id: 8,
      check_suite_id: 18,
      head_branch: "paws/eng-1",
      event: "pull_request",
      run_attempt: 1,
      run_started_at: "2026-12-04T00:19:00Z",
      updated_at: "2026-12-04T00:19:00Z",
    };
    fake.runs.push(pull);
    await deliver("pull", 18, "check_suite", "requested");
    await itemCi.idle();
    expect(await read()).toMatchObject([
      { kind: "pull_request", runId: 8, attempt: 1 },
      { kind: "candidate", runId: 7, attempt: 2, updatedAt: started, failedJobs: [] },
    ]);
  } finally {
    await close();
  }
});

test("item CI keeps four active, coalesces waiting suites, and drains after drops and failures", async () => {
  const firstFour = Promise.withResolvers<void>();
  const releaseFirst = Promise.withResolvers<void>();
  const releaseOthers = Promise.withResolvers<void>();
  const fifth = Promise.withResolvers<void>();
  const calls: unknown[] = [];
  const lines: string[] = [];
  const restore = setJournalSink((line) => lines.push(line));
  const queue = createItemCiQueue(async (_event, payload) => {
    calls.push(payload);
    if (calls.length === 4) firstFour.resolve();
    if (calls.length === 5) fifth.resolve();
    await (payload === 0 ? releaseFirst.promise : releaseOthers.promise);
    if (payload === 0) throw new Error("Actions read failed");
  });
  const head_sha = "a".repeat(40);
  const repository = { full_name: "acme/app" };
  const suite = { repository, check_suite: { id: 17, head_sha } };
  try {
    for (let i = 0; i < 4; i++) queue.enqueue("check_suite", i);
    await firstFour.promise;
    queue.enqueue("check_run", { repository, check_run: { head_sha, check_suite: { id: 17 } } });
    queue.enqueue("check_suite", suite);
    for (let i = 4; i < 203; i++) queue.enqueue("check_suite", i);
    queue.enqueue("check_suite", suite);
    queue.enqueue("check_suite", 203);
    expect(calls).toEqual([0, 1, 2, 3]);
    expect(lines).toEqual([expect.stringContaining("dropped delivery")]);
    releaseFirst.resolve();
    await fifth.promise;
    expect(calls).toEqual([0, 1, 2, 3, suite]);
    expect(lines[1]).toContain("operation=mergeJobs.itemCi error=Actions read failed");
  } finally {
    releaseFirst.resolve();
    releaseOthers.resolve();
    await queue.idle();
    restore();
  }
  expect(calls).toEqual([0, 1, 2, 3, suite, ...Array.from({ length: 199 }, (_, i) => i + 4)]);
});

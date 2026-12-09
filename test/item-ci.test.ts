import { generateKeyPairSync } from "node:crypto";
import { expect, test } from "bun:test";
import {
  createLiveStatusProvider,
  handleStatusRequest,
  parseIssueDetailResponse,
} from "../src/dashboard";
import { bindWorkItemRepository, insertQueuedItem } from "../src/db";
import { createAppTokenProvider, createFakeCiRuns, type GitHubClient } from "../src/github";
import { acceptGitHubDelivery } from "../src/loop";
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
    const listingStarted = Promise.withResolvers<void>();
    const finishListing = Promise.withResolvers<void>();
    let calls = 0;
    let jobReads = 0;
    let logReads = 0;
    const client: GitHubClient = {
      async request(request) {
        calls++;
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
        if (response) return response;
        if (request.accept === "text") {
          logReads++;
          return {
            status: 200,
            body: "    at (test/a.test.ts:124:8)\n(fail) rejects invalid updates",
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
    const deliver = (
      deliveryId: string,
      id: number,
      event = "check_suite",
      action = "completed",
    ) => {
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
        { deliveryId, event, payload },
        2,
        undefined,
        undefined,
        () => binding,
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
    await deliver("check-run", 17, "check_run");
    expect(calls).toBe(0);
    await deliver("candidate", 17);
    expect(await read()).toMatchObject([
      { kind: "candidate", status: "completed", failedJobs: [] },
    ]);
    const beforeDuplicate = calls;
    expect(await deliver("candidate", 17)).toBe(false);
    expect(calls).toBe(beforeDuplicate);
    const retry = deliver("retry", 17);
    await listingStarted.promise;
    try {
      await deliver("concurrent", 17);
      expect(jobReads).toBe(2);
    } finally {
      finishListing.resolve();
      expect(await retry).toBe(true);
    }
    await deliver("duplicate", 17);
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
    expect(await read()).toMatchObject([
      { kind: "pull_request", runId: 8, attempt: 1 },
      { kind: "candidate", runId: 7, attempt: 2, updatedAt: started, failedJobs: [] },
    ]);
  } finally {
    await close();
  }
});

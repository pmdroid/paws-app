import { expect, test } from "bun:test";
import {
  createLiveStatusProvider,
  handleStatusRequest,
  parseIssueDetailResponse,
} from "../src/dashboard";
import { bindWorkItemRepository, insertQueuedItem } from "../src/db";
import { createFakeCiRuns, type GitHubBinding } from "../src/github";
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
    let logReads = 0;
    const binding: GitHubBinding = {
      appId: "",
      installationId: "",
      privateKeyPem: "",
      tokenProvider: { mode: "app", tokenFor: async () => "fake-token" },
      client: {
        async request(request) {
          const response = fake.respond(request);
          if (response) return response;
          if (request.accept === "text") {
            logReads++;
            return {
              status: 200,
              body: "    at (test/a.test.ts:124:8)\n(fail) rejects invalid updates",
            };
          }
          return {
            status: 200,
            body: { jobs: [{ id: 99, name: "test (2/6)", conclusion: "failure" }] },
          };
        },
      },
    };
    const deliver = (deliveryId: string, id: number, event = "check_run") => {
      const suite = { id, head_sha };
      const payload = JSON.stringify({
        repository: { full_name },
        action: "completed",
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
    await deliver("candidate", 17);
    await deliver("duplicate", 17);
    const tests = [{ name: "rejects invalid updates", location: "test/a.test.ts:124" }];
    expect(await read()).toMatchObject([
      { kind: "candidate", attempt: 1, failedJobs: [{ name: "test (2/6)", tests }] },
    ]);
    expect(logReads).toBe(1);
    Object.assign(candidate, { run_attempt: 2, status: "in_progress", conclusion: null });
    await deliver("rerun", 17);
    const pull = {
      ...candidate,
      id: 8,
      check_suite_id: 18,
      head_branch: "paws/eng-1",
      event: "pull_request",
      run_attempt: 1,
      updated_at: "2026-12-04T00:19:00Z",
    };
    fake.runs.push(pull);
    await deliver("pull", 18, "check_suite");
    expect(await read()).toMatchObject([
      { kind: "pull_request", runId: 8, attempt: 1 },
      { kind: "candidate", runId: 7, attempt: 2, failedJobs: [] },
    ]);
  } finally {
    await close();
  }
});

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
    await bindWorkItemRepository(db, "eng-1", {
      owner: "acme",
      repo: "app",
      remoteUrl: "https://github.com/acme/app.git",
    });
    const head = "a".repeat(40);
    const candidate = {
      id: 7,
      check_suite_id: 17,
      head_sha: head,
      head_branch: "paws-ci/eng-1",
      head_repository: { full_name: "acme/app" },
      event: "push",
      run_attempt: 1,
      status: "completed",
      conclusion: "failure",
      updated_at: "2026-12-04T00:17:00Z",
    };
    const fake = createFakeCiRuns([candidate]);
    let jobs = 0;
    let logs = 0;
    const binding: GitHubBinding = {
      appId: "",
      installationId: "",
      privateKeyPem: "",
      tokenProvider: { mode: "app", tokenFor: async () => "fake-token" },
      client: {
        async request(request) {
          const response = fake.respond(request);
          if (response) return response;
          if (request.path.endsWith("/logs")) {
            logs++;
            return {
              status: 200,
              body: "test/a.test.ts:\n    at <anonymous> (/repo/test/a.test.ts:124:8)\n(fail) handles rejected updates [1.01ms]",
            };
          }
          jobs++;
          return {
            status: 200,
            body: { jobs: [{ id: 99, name: "test (2/6)", conclusion: "failure" }] },
          };
        },
      },
    };
    const deliver = (deliveryId: string, suiteId: number, event = "check_run") =>
      acceptGitHubDelivery(
        db,
        {
          deliveryId,
          event,
          payload: JSON.stringify({
            action: "completed",
            repository: { full_name: "acme/app" },
            check_run: { head_sha: head, check_suite: { id: suiteId } },
            ...(event === "check_suite"
              ? { check_suite: { id: suiteId, head_sha: head, head_branch: "paws/eng-1" } }
              : {}),
          }),
        },
        2,
        undefined,
        undefined,
        () => binding,
      );
    const read = async () => {
      const response = (await handleStatusRequest(
        new Request("http://127.0.0.1/api/issues/eng-1"),
        { provider: createLiveStatusProvider(db) },
      ))!;
      const parsed = parseIssueDetailResponse(await response.json());
      if (!parsed.ok) throw new Error(parsed.error);
      expect(parsed.response.verdicts).toEqual([]);
      return parsed.response.ciRuns;
    };
    await deliver("candidate", 17);
    await deliver("duplicate", 17);
    expect(await read()).toMatchObject([
      {
        kind: "candidate",
        attempt: 1,
        failedJobs: [
          {
            name: "test (2/6)",
            tests: [{ name: "handles rejected updates", location: "/repo/test/a.test.ts:124" }],
          },
        ],
      },
    ]);
    expect([jobs, logs]).toEqual([1, 1]);
    candidate.run_attempt = 2;
    candidate.status = "in_progress";
    candidate.updated_at = "2026-12-04T00:18:00Z";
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
      {
        kind: "pull_request",
        runId: 8,
        attempt: 1,
        url: "https://github.com/acme/app/actions/runs/8/attempts/1",
      },
      { kind: "candidate", runId: 7, attempt: 2, failedJobs: [] },
    ]);
  } finally {
    await close();
  }
});

import { GitHubTokenError } from "../host-fault";
import { expect, test } from "bun:test";
import type { TokenPurpose } from "./auth";
import { cancelSupersededCiRuns } from "./ci-cancel";
import { createFakeCiRuns, type FakeCiRun } from "./fake";

const branch = "paws-ci/pas-1";
const newer = "d".repeat(40);

function superseded(runs: FakeCiRun[], write = true, cancelStatus?: number) {
  const fake = createFakeCiRuns(runs);
  const purposes: TokenPurpose[] = [];
  const result = cancelSupersededCiRuns({
    client: {
      request: async (request) =>
        cancelStatus && request.method === "POST"
          ? { status: cancelStatus, body: {} }
          : (fake.respond(request) ?? { status: 404, body: {} }),
    },
    owner: "owner",
    repo: "repo",
    branch,
    sha: newer,
    previous: "a".repeat(40),
    tokenProvider: {
      mode: "app",
      tokenFor: async (purpose) => {
        purposes.push(purpose);
        if (purpose === "ci_rerun" && !write)
          throw new GitHubTokenError("no actions write", { status: 422, body: {} });
        return "token";
      },
    },
  });
  return { fake, purposes, result };
}

test("before a newer candidate is pushed, the older candidates' queued and running runs on its branch are cancelled", async () => {
  const { fake, result } = superseded([
    { id: 1, head_sha: "a".repeat(40), head_branch: branch, status: "queued" },
    { id: 2, head_sha: "a".repeat(40), head_branch: branch, status: "in_progress" },
    { id: 3, head_sha: "c".repeat(40), head_branch: branch, status: "completed" },
    { id: 4, head_sha: newer, head_branch: branch, status: "queued" },
    { id: 5, head_sha: "a".repeat(40), head_branch: "paws-ci/pas-2", status: "queued" },
  ]);
  expect(await result).toEqual({ cancelled: [1, 2] });
  expect(fake.cancelled).toEqual([1, 2]);
  expect(fake.runs.find((run) => run.id === 4)?.status).toBe("queued");
  expect(fake.runs.find((run) => run.id === 5)?.status).toBe("queued");
});

test("a live run on an unrecognized head is kept", async () => {
  const { fake, result, purposes } = superseded([
    { id: 1, head_sha: "b".repeat(40), head_branch: branch, status: "queued" },
  ]);
  expect((await result).refused).toContain("no matching Paws publication");
  expect(fake.cancelled).toEqual([]);
  expect(purposes).toEqual(["merge"]);
});

test("with nothing live to cancel no Actions write token is minted", async () => {
  const { purposes, result } = superseded([
    { id: 3, head_sha: "c".repeat(40), head_branch: branch, status: "completed" },
    { id: 4, head_sha: newer, head_branch: branch, status: "in_progress" },
  ]);
  expect(await result).toEqual({ cancelled: [] });
  expect(purposes).toEqual(["merge"]);
});

test("an App without Actions write cancels nothing and says so", async () => {
  const { fake, result } = superseded(
    [{ id: 1, head_sha: "a".repeat(40), head_branch: branch, status: "queued" }],
    false,
  );
  expect(await result).toEqual({
    cancelled: [],
    refused:
      "run 1 of an older candidate is still live and the GitHub App lacks Actions write permission",
  });
  expect(fake.cancelled).toEqual([]);
});

test("a cancel GitHub answers with another status fails instead of counting as cancelled", async () => {
  const { result } = superseded(
    [{ id: 1, head_sha: "a".repeat(40), head_branch: branch, status: "queued" }],
    true,
    500,
  );
  await expect(result).rejects.toThrow("GitHub refused to cancel run 1: status 500");
});

test("a repository without the ci.yml workflow has nothing to cancel, and another listing failure throws", async () => {
  const listing = (status: number) =>
    cancelSupersededCiRuns({
      client: { request: async () => ({ status, body: {} }) },
      owner: "owner",
      repo: "repo",
      branch,
      sha: newer,
      previous: "a".repeat(40),
      tokenProvider: { mode: "app", tokenFor: async () => "token" },
    });
  expect(await listing(404)).toEqual({ cancelled: [] });
  await expect(listing(500)).rejects.toThrow(
    `GitHub did not list the runs of ${branch}: status 500`,
  );
});

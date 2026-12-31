import {
  CI_ALREADY_RERUN,
  CI_RERUN_PERMISSION_MISSING,
  rerunFailedCi,
  type GitHubClient,
} from "../../test/github-fixture";
import { afterEach, expect, test } from "bun:test";
import { getWorkItem, insertQueuedItem, listCiReruns, type Db } from "../db";
import { rerunItemCi } from "../merge";
import { tempStore } from "../../test/pglite";

const head = "c".repeat(40);
const open: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const close of open.splice(0)) await close();
});

async function database() {
  const { db, close } = await tempStore();
  open.push(close);
  return db;
}

function fakeGitHub(rerunStatus = 201) {
  const posts: string[] = [];
  const client: GitHubClient = {
    async request(request) {
      if (request.path === "/repos/owner/repo/pulls/7")
        return { status: 200, body: { state: "open", head: { sha: head } } };
      if (request.path.startsWith(`/repos/owner/repo/commits/${head}/check-runs`))
        return {
          status: 200,
          body: {
            check_runs: [
              {
                id: 1,
                name: "test",
                status: "completed",
                conclusion: "cancelled",
                html_url: "https://github.com/owner/repo/actions/runs/41545628595/job/1",
                app: { slug: "github-actions" },
              },
            ],
          },
        };
      if (request.method === "POST") {
        posts.push(request.path);
        return { status: rerunStatus, body: {} };
      }
      throw new Error(`unexpected request ${request.path}`);
    },
  };
  return { client, posts };
}

function rerun(
  db: Db,
  client: GitHubClient,
  journal: string[],
  reason: string,
  agentTurnVersion: number | null = 7,
) {
  return rerunItemCi({
    store: db,
    itemId: "item",
    label: "PAS-1",
    reason,
    rerun: (claims) =>
      rerunFailedCi({
        client,
        owner: "owner",
        repo: "repo",
        prNumber: 7,
        tokenProvider: { mode: "token", tokenFor: async () => "token" },
        ...claims,
      }),
    now: () => 1_000,
    journal: (line) => journal.push(line),
    ...(agentTurnVersion !== null ? { agentTurnVersion } : {}),
  }).then(({ answer }) => answer);
}

test("the item records the agent's reason and refuses a second re-run of the same commit", async () => {
  const db = await database();
  await insertQueuedItem(db, { id: "item" });
  const github = fakeGitHub();
  const journal: string[] = [];
  const reason = "runner-session-helpers timed out at 30 s; this change touches only docs";
  expect(await rerun(db, github.client, journal, reason)).toContain("41545628595");
  expect(await rerun(db, github.client, journal, "again")).toBe(CI_ALREADY_RERUN);
  expect(github.posts).toEqual(["/repos/owner/repo/actions/runs/41545628595/rerun-failed-jobs"]);
  expect(await listCiReruns(db, "item")).toEqual([
    {
      itemId: "item",
      head,
      source: "agent",
      agentTurnVersion: 7,
      runIds: [41545628595],
      reason,
      at: 1_000,
    },
  ]);
  expect(journal).toEqual([
    `item PAS-1 CI re-run requested by the agent on ccccccc, workflow run 41545628595: ${JSON.stringify(reason)}`,
  ]);
});

test("a 403 from GitHub answers with the permission message and leaves the item alone", async () => {
  const db = await database();
  const before = await insertQueuedItem(db, { id: "item" });
  const journal: string[] = [];
  const answer = await rerun(db, fakeGitHub(403).client, journal, "flaky shard");
  expect(answer.startsWith(CI_RERUN_PERMISSION_MISSING)).toBe(true);
  expect(answer).toContain("with status 403");
  expect(await listCiReruns(db, "item")).toEqual([]);
  expect(journal).toEqual([]);
  const after = await getWorkItem(db, "item");
  expect(after?.state).toBe(before.state);
  expect(after?.version).toBe(before.version);
});

test("Paws and the agent can each re-run the same head once", async () => {
  const db = await database();
  await insertQueuedItem(db, { id: "item" });
  const journal: string[] = [];
  const github = fakeGitHub();
  expect(await rerun(db, github.client, journal, "cancelled or timed-out CI job", null)).toContain(
    "41545628595",
  );
  expect(await rerun(db, github.client, journal, "again", null)).toBe(CI_ALREADY_RERUN);
  expect(journal).toEqual([
    'item PAS-1 CI re-run requested by Paws on ccccccc, workflow run 41545628595: "cancelled or timed-out CI job"',
  ]);
  const attempts = await Promise.all([
    rerun(db, github.client, journal, "unrelated failure"),
    rerun(db, github.client, journal, "second agent call"),
  ]);
  expect(attempts.filter((answer) => answer === CI_ALREADY_RERUN)).toHaveLength(1);
  expect(attempts.some((answer) => answer.includes("41545628595"))).toBe(true);
  expect(github.posts).toHaveLength(2);
  expect(await listCiReruns(db, "item")).toMatchObject([
    { head, source: "agent", agentTurnVersion: 7 },
    { head, source: "automatic" },
  ]);
});

test("a re-run whose answer got lost is never sent again by itself", async () => {
  const db = await database();
  await insertQueuedItem(db, { id: "item" });
  const github = fakeGitHub();
  const lost: GitHubClient = {
    async request(request) {
      const answer = await github.client.request(request);
      if (request.method === "POST") throw new Error("socket closed");
      return answer;
    },
  };
  await expect(rerun(db, lost, [], "flaky shard", null)).rejects.toThrow();
  expect(await rerun(db, github.client, [], "again", null)).toBe(CI_ALREADY_RERUN);
  expect(github.posts).toHaveLength(1);
});

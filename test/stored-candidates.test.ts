import { afterEach, expect, test } from "bun:test";
import { getItemCandidate, recordItemCandidate } from "../src/db";
import { CHECKPOINT_COMMIT_MESSAGE } from "../src/core";
import { isCodeHostError } from "../src/plugins";
import {
  pushBranch,
  deleteRemoteBranch,
  readBranchTip,
  readRef,
  type GitHubClient,
} from "../packages/plugin-github/src/github";
import {
  ensureStoredStartOnGitHub,
  RemoteStartUnverified,
  storedCheckpointStart,
  type GitHubCommits,
} from "../src/runner-backend";
import { describePglite, insertWorkItem, type PgliteTestDb } from "./pglite-fixtures";

const opened: PgliteTestDb[] = [];
afterEach(async () => {
  for (const handle of opened.splice(0)) await handle.close();
});

const MAIN = "a".repeat(40);
const CANDIDATE = "b".repeat(40);
const tokenProvider = { mode: "app" as const, tokenFor: async () => "ghs_test" };

function fakeRefs(branches: Record<string, string>, race?: string) {
  const updates: { name: string; beforeOid: string; afterOid: string; force: boolean }[] = [];
  const calls: string[] = [];
  const client: GitHubClient = {
    async request({ method, path, body }) {
      calls.push(`${method} ${path}`);
      const route = path.replace("/repos/acme/app", "");
      const read = /^\/git\/ref\/heads\/(.+)$/.exec(route);
      if (method === "GET" && read) {
        const sha = branches[read[1]!];
        return sha
          ? { status: 200, body: { object: { sha: sha.toUpperCase(), type: "commit" } } }
          : { status: 404, body: { message: "Not Found" } };
      }
      if (method === "GET" && route === "") return { status: 200, body: { node_id: "app-id" } };
      if (method === "GET") return { status: 404, body: { message: "Not Found" } };
      const { ref, sha } = body as { ref?: string; sha: string };
      if (method === "POST" && route === "/git/refs" && ref) {
        const branch = ref.replace("refs/heads/", "");
        if (race) branches[branch] = race;
        if (branches[branch]) return { status: 422, body: {} };
        branches[branch] = sha;
        return { status: 201, body: {} };
      }
      if (method === "POST" && route === "/graphql") {
        const {
          query,
          variables: { input },
        } = body as {
          query: string;
          variables: {
            input: { repositoryId: string; clientMutationId: string; refUpdates: typeof updates };
          };
        };
        expect(query).toContain("updateRefs(");
        expect(input.repositoryId).toBe("app-id");
        expect(input.refUpdates).toHaveLength(1);
        const update = input.refUpdates[0]!;
        updates.push(update);
        const branch = update.name.replace("refs/heads/", "");
        if (race) branches[branch] = race;
        if (branches[branch] !== update.beforeOid)
          return { status: 200, body: { errors: [{ message: "ref changed" }] } };
        if (update.afterOid === "0".repeat(40)) delete branches[branch];
        else branches[branch] = update.afterOid;
        return {
          status: 200,
          body: { data: { updateRefs: { clientMutationId: input.clientMutationId } } },
        };
      }
      return { status: 404, body: { message: "Not Found" } };
    },
  };
  return { client, calls, branches, updates };
}

const noGit = async () => {
  throw new Error("git must not run");
};

function publish(
  client: GitHubClient,
  candidate: string,
  expected: string | null = null,
  branch?: string,
) {
  return pushBranch({
    expected,
    ...(branch ? { branch } : {}),
    worktree: "/paws/repos/acme/app.git",
    candidate,
    client,
    issue: "ACME-1",
    branchKey: "acme-1",
    owner: "acme",
    repo: "app",
    gitExec: noGit,
    tokenProvider,
  });
}

test("the branch tip comes from the refs API and an absent branch reads as null", async () => {
  const { client, calls } = fakeRefs({ main: MAIN });
  const read = (branch: string) =>
    readBranchTip({ client, owner: "acme", repo: "app", branch, tokenProvider });
  expect(await read("main")).toBe(MAIN);
  expect(await read("paws/acme-1")).toBeNull();
  expect(calls).toEqual([
    "GET /repos/acme/app/git/ref/heads/main",
    "GET /repos/acme/app/git/ref/heads/paws/acme-1",
  ]);
});

test("a stored candidate publishes through the refs API without git", async () => {
  const github = fakeRefs({ main: MAIN });
  expect(await publish(github.client, CANDIDATE)).toEqual({
    branch: "paws/acme-1",
    head: CANDIDATE,
  });
  expect(github.branches["paws/acme-1"]).toBe(CANDIDATE);
  expect(github.calls.at(-1)).toBe("POST /repos/acme/app/git/refs");

  const moved = "c".repeat(40);
  await publish(github.client, moved, CANDIDATE);
  expect(github.branches["paws/acme-1"]).toBe(moved);
  expect(github.calls.at(-1)).toBe("POST /graphql");
  expect(github.updates).toEqual([
    { name: "refs/heads/paws/acme-1", beforeOid: CANDIDATE, afterOid: moved, force: true },
  ]);

  github.calls.length = 0;
  await publish(github.client, moved, CANDIDATE);
  expect(github.calls).toEqual(["GET /repos/acme/app/git/ref/heads/paws/acme-1"]);
});

test("a branch whose tip differs from the expected head is not moved", async () => {
  const theirs = "d".repeat(40);
  const github = fakeRefs({ main: MAIN, "paws/acme-1": theirs });
  const error = await publish(github.client, CANDIDATE, MAIN).catch((caught: unknown) => caught);
  expect(isCodeHostError(error)).toBe(true);
  expect(error).toMatchObject({ code: "branch_moved", tip: theirs });
  expect(github.branches["paws/acme-1"]).toBe(theirs);
  expect(github.calls.some((call) => !call.startsWith("GET "))).toBe(false);
});

test("a stored candidate never overwrites a push between reading and updating a ref", async () => {
  const theirs = "d".repeat(40);
  for (const previous of [MAIN, null]) {
    const github = fakeRefs(previous ? { "paws/acme-1": previous } : {}, theirs);
    const error = await publish(github.client, CANDIDATE, previous).catch(
      (caught: unknown) => caught,
    );
    expect(error).toMatchObject({ code: "branch_moved", tip: theirs });
    expect(github.branches["paws/acme-1"]).toBe(theirs);
  }
});

test("a stored candidate cannot resurrect a deleted ref or update an unknown tip", async () => {
  const github = fakeRefs({});
  await expect(publish(github.client, CANDIDATE, MAIN)).rejects.toMatchObject({
    code: "branch_moved",
    tip: null,
  });
  await expect(publish(github.client, "0".repeat(40))).rejects.toThrow();
  expect(github.calls.every((call) => call.startsWith("GET "))).toBe(true);
  const methods: string[] = [];
  const client: GitHubClient = {
    async request({ method }) {
      methods.push(method);
      return { status: 200, body: { object: { sha: null } } };
    },
  };
  await expect(publish(client, CANDIDATE)).rejects.toThrow();
  expect(methods).toEqual(["GET"]);
});

test("stored candidates on linked branches require a fast-forward and an exact tip", async () => {
  const github = fakeRefs({ "feature/linked": MAIN });
  await publish(github.client, CANDIDATE, MAIN, "feature/linked");
  expect(github.updates).toEqual([
    { name: "refs/heads/feature/linked", beforeOid: MAIN, afterOid: CANDIDATE, force: false },
  ]);
});

test("cleanup only removes the exact Paws tip and leaves concurrent work alone", async () => {
  const theirs = "d".repeat(40);
  for (const branch of ["paws/acme-1", "paws-ci/acme-1"]) {
    for (const race of [undefined, theirs]) {
      const github = fakeRefs({ [branch]: CANDIDATE }, race);
      await deleteRemoteBranch({
        client: github.client,
        owner: "acme",
        repo: "app",
        tokenProvider,
        branch,
        expected: CANDIDATE,
      });
      expect(github.branches[branch]).toBe(race);
      expect(github.updates).toEqual([
        {
          name: "refs/heads/" + branch,
          beforeOid: CANDIDATE,
          afterOid: "0".repeat(40),
          force: false,
        },
      ]);
    }
  }
});

test("cleanup skips a missing lease, a stale lease and non-Paws branches", async () => {
  const github = fakeRefs({ "paws/acme-1": CANDIDATE, main: MAIN });
  const clean = (branch: string, expected: string) =>
    deleteRemoteBranch({
      client: github.client,
      owner: "acme",
      repo: "app",
      tokenProvider,
      branch,
      expected,
    });
  await clean("paws/acme-1", "");
  await clean("paws/acme-1", MAIN);
  await clean("main", MAIN);
  expect(github.branches).toEqual({ "paws/acme-1": CANDIDATE, main: MAIN });
  expect(github.calls.every((call) => call.startsWith("GET "))).toBe(true);
});

test("a refused branch move fails the publication", async () => {
  const client: GitHubClient = {
    async request({ method }) {
      return method === "GET"
        ? { status: 404, body: { message: "Not Found" } }
        : { status: 422, body: { message: "Object does not exist" } };
    },
  };
  await expect(publish(client, CANDIDATE)).rejects.toThrow(/push failed: moving paws\/acme-1/);
});

describePglite((open) => {
  test("candidate commits round-trip through the database", async () => {
    const handle = await open();
    opened.push(handle);
    await insertWorkItem(handle.db, "item");
    const github = fakeRefs({ main: MAIN });
    const start = await readBranchTip({
      client: github.client,
      owner: "acme",
      repo: "app",
      branch: "main",
      tokenProvider,
    });
    await recordItemCandidate(handle.db, {
      itemId: "item",
      sha: start!,
      branch: "paws/acme-1",
      recordedAt: 1,
    });
    expect(await getItemCandidate(handle.db, "item")).toEqual({
      itemId: "item",
      sha: MAIN,
      branch: "paws/acme-1",
      recordedAt: 1,
    });
    await recordItemCandidate(handle.db, {
      itemId: "item",
      sha: CANDIDATE,
      branch: "paws/acme-1",
      recordedAt: 2,
    });
    const stored = await getItemCandidate(handle.db, "item");
    expect(stored?.sha).toBe(CANDIDATE);
    await publish(github.client, stored!.sha);
    expect(github.branches["paws/acme-1"]).toBe(CANDIDATE);
  });
});

test("a hidden checkpoint ref reads through the refs API", async () => {
  const { client, calls } = fakeRefs({});
  expect(
    await readRef({
      client,
      owner: "acme",
      repo: "app",
      ref: "refs/paws/checkpoints/paws/acme-1",
      tokenProvider,
    }),
  ).toBeNull();
  expect(calls).toEqual(["GET /repos/acme/app/git/ref/paws/checkpoints/paws/acme-1"]);
});

function commits(
  refs: Record<string, string>,
  history: Record<string, string[]>,
  log: Record<string, { subject: string; parents: string[] }> = {},
): GitHubCommits {
  return {
    ref: async (name) => refs[name] ?? null,
    contains: async (tip, sha) => tip === sha || (history[tip] ?? []).includes(sha),
    commit: async (sha) => log[sha] ?? { subject: "work", parents: [] },
  };
}

function startInput(github: GitHubCommits, moved: string[], saved: string[]) {
  return {
    head: CANDIDATE,
    branch: "paws/acme-1",
    github,
    baseSha: MAIN,
    persistFallback: async (fallback: { start: string }) => void saved.push(fallback.start),
    moveCandidate: async (sha: string) => void moved.push(sha),
    signal: new AbortController().signal,
  };
}

test("a stored head GitHub holds starts as is", async () => {
  const moved: string[] = [];
  const github = commits(
    { "refs/heads/main": MAIN, "refs/heads/paws/acme-1": CANDIDATE },
    { [CANDIDATE]: [MAIN] },
  );
  expect(await ensureStoredStartOnGitHub(startInput(github, moved, []))).toEqual({
    status: "remote",
    head: CANDIDATE,
  });
  expect(moved).toEqual([]);
});

test("a stored head GitHub lacks falls back to the branch tip and moves the candidate", async () => {
  const tip = "d".repeat(40);
  const moved: string[] = [];
  const saved: string[] = [];
  const github = commits(
    { "refs/heads/main": MAIN, "refs/heads/paws/acme-1": tip },
    { [tip]: [MAIN] },
  );
  expect(await ensureStoredStartOnGitHub(startInput(github, moved, saved))).toMatchObject({
    status: "fallback",
    head: CANDIDATE,
    start: tip,
  });
  expect(saved).toEqual([tip]);
  expect(moved).toEqual([tip]);
});

test("a stored head with no branch falls back to its base on main", async () => {
  const moved: string[] = [];
  const github = commits({ "refs/heads/main": MAIN }, {});
  expect(await ensureStoredStartOnGitHub(startInput(github, moved, []))).toMatchObject({
    status: "fallback",
    start: MAIN,
  });
  expect(moved).toEqual([MAIN]);
});

test("a stored head with nothing on GitHub to start from is unverified", async () => {
  const moved: string[] = [];
  const github = commits({ "refs/heads/main": "e".repeat(40) }, {});
  await expect(
    ensureStoredStartOnGitHub({ ...startInput(github, moved, []), baseSha: "f".repeat(40) }),
  ).rejects.toBeInstanceOf(RemoteStartUnverified);
  expect(moved).toEqual([]);
});

test("a failed branch lookup leaves the start unverified and the candidate in place", async () => {
  const moved: string[] = [];
  const saved: string[] = [];
  const github: GitHubCommits = {
    ...commits({ "refs/heads/main": MAIN }, {}),
    ref: async (name) => {
      if (name === "refs/heads/main") return MAIN;
      throw new Error("GitHub GET failed with status 502");
    },
  };
  await expect(ensureStoredStartOnGitHub(startInput(github, moved, saved))).rejects.toBeInstanceOf(
    RemoteStartUnverified,
  );
  expect(moved).toEqual([]);
  expect(saved).toEqual([]);
});

test("a hidden checkpoint is checked through the API and starts on its parent", async () => {
  const checkpoint = "9".repeat(40);
  const signal = new AbortController().signal;
  const github = commits(
    {},
    { [CANDIDATE]: [MAIN] },
    { [checkpoint]: { subject: CHECKPOINT_COMMIT_MESSAGE, parents: [CANDIDATE] } },
  );
  expect(await storedCheckpointStart(github, checkpoint, [MAIN], signal)).toBe(CANDIDATE);
  expect(await storedCheckpointStart(github, CANDIDATE, ["e".repeat(40), MAIN], signal)).toBe(
    CANDIDATE,
  );
  expect(await storedCheckpointStart(github, checkpoint, ["e".repeat(40)], signal)).toBeNull();
  const failing: GitHubCommits = {
    ...github,
    contains: async () => {
      throw new Error("GitHub GET failed with status 502");
    },
  };
  await expect(storedCheckpointStart(failing, checkpoint, [MAIN], signal)).rejects.toThrow(/502/);
});

test("a matching stored CI candidate is not proof that Paws published it", async () => {
  const branch = "paws-ci/acme-1";
  for (const github of [
    fakeRefs({ [branch]: CANDIDATE }),
    fakeRefs({}, CANDIDATE),
    fakeRefs({ [branch]: MAIN }, CANDIDATE),
  ]) {
    const expected = github.branches[branch] === MAIN ? MAIN : null;
    await expect(publish(github.client, CANDIDATE, expected, branch)).rejects.toMatchObject({
      code: "branch_moved",
      tip: CANDIDATE,
    });
    expect(github.branches[branch]).toBe(CANDIDATE);
  }
});

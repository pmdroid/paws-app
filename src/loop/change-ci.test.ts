import { expect, test } from "bun:test";
import { RepositoryUnavailableError } from "../git";
import {
  createFakeCodeHost,
  type ChangeState,
  type CodeHost,
  type FakeHostCheck,
} from "../plugins";
import { createCiHost, hostCheck } from "../../test/ci-host";
import {
  head as HEAD,
  readMergeReadiness,
  stateLane,
  withChecks,
} from "../../test/merge/read-readiness";
import {
  createFakeCheckRuns,
  fakeRequiredChecks,
  readHeadCheckRuns,
  type FakeRequired,
  type GitHubClient,
} from "../../test/github-fixture";
import { judgeChangeCi, readChangeCi } from "./change-ci";

const NOW = Date.UTC(2026, 0, 2);
const MINUTE = 60_000;

async function opened() {
  const { host, remote, repository } = createCiHost();
  const head = remote.branches.get("paws/contract")!;
  const change = { repository, branch: "paws/contract", expectedHead: head };
  const result = await host.changes.open({ ...change, base: "main", title: "Change", body: "" });
  if (result.outcome !== "opened") throw new Error(result.outcome);
  return { host, remote, repository, head, ref: result.change.ref };
}

/* Why: The fake host's own answers, with only what a test is about changed. */
function withState(host: CodeHost, change: Partial<ChangeState>): CodeHost {
  return {
    ...host,
    async state(...input) {
      const read = await host.state(...input);
      return read.outcome === "ready" ? { ...read, state: { ...read.state, ...change } } : read;
    },
  };
}

const ci = async (state: Partial<ChangeState>, now = NOW) => {
  const { host, head, ref } = await opened();
  return (await readChangeCi(withState(host, state), ref, head, now)).ci;
};
const checks = (...value: ReturnType<typeof hostCheck>[]) => ({ known: true, value }) as const;

test("passed and skipped checks are green", async () => {
  const all = [hostCheck("test", "passed"), hostCheck("deploy", "skipped")];
  expect(await ci({ checks: checks(...all) })).toEqual({ state: "green", checks: all });
});

test.each(["queued", "running", "unknown"] as const)(
  "a check that is %s never counts as passed",
  async (state) => {
    expect(
      await ci({ checks: checks(hostCheck("lint", "passed"), hostCheck("test", state)) }),
    ).toEqual({ state: "pending", message: "Waiting for checks: test." });
  },
);

test.each([
  ["an empty entry", null, "The host sent a check without a name."],
  [
    "a check without a name",
    { name: null, state: "success" },
    "The host sent a check without a name.",
  ],
] as const)(
  "a passed check beside %s gives unknown",
  async (_name, entry: FakeHostCheck, message) => {
    const { remote, plugin, context, connection, repository } = createFakeCodeHost({
      checks: [{ name: "test", state: "success" }, entry],
    });
    const host = plugin.host(context, connection);
    const head = remote.branches.get("paws/contract")!;
    const change = { repository, branch: "paws/contract", expectedHead: head };
    await host.changes.open({ ...change, base: "main", title: "Change", body: "" });
    const read = () => readChangeCi(host, { repository, number: 1 }, head, NOW);
    expect((await read()).ci).toEqual({ state: "unknown", message });
    remote.checks = [{ name: "test", state: "success" }];
    remote.fault = "page";
    expect((await read()).ci).toEqual({
      state: "unknown",
      message: "The host left out a page of checks.",
    });
    remote.fault = "rules";
    expect((await read()).ci).toMatchObject({ state: "unknown" });
    remote.fault = null;
    expect((await read()).ci).toMatchObject({ state: "green" });
  },
);

test("a failed check without logs is named with its link", async () => {
  const { host, head, ref } = await opened();
  const failed = hostCheck("test", "failed", { run: { runId: "7", jobId: "70" } });
  const { checkLogs: _, ...without } = withState(host, {
    checks: checks(failed, hostCheck("lint", "failed")),
    baseChecks: checks(hostCheck("lint", "failed")),
  });
  const failedChecks = [
    { name: "test", url: failed.url, failsOnBase: false, logTail: null },
    { name: "lint", url: hostCheck("lint", "failed").url, failsOnBase: true, logTail: null },
  ];
  expect((await readChangeCi(without, ref, head, NOW)).ci).toEqual({
    state: "failed",
    failedChecks,
  });
  const withLogs = {
    ...without,
    checkLogs: async () => ({ state: "ready", value: "1 test failed" }) as const,
  };
  expect((await readChangeCi(withLogs, ref, head, NOW)).ci).toEqual({
    state: "failed",
    failedChecks: [{ ...failedChecks[0]!, logTail: "1 test failed" }, failedChecks[1]!],
  });
});

test("a repository without checks is green once CI had time to start", async () => {
  const none = { checks: checks(), baseChecks: checks(), headPushedAt: NOW };
  expect(await ci(none, NOW + 4 * MINUTE)).toEqual({
    state: "pending",
    message: "Waiting for CI on the candidate commit.",
  });
  expect(await ci(none, NOW + 5 * MINUTE)).toEqual({ state: "green", checks: [] });
  const unread = { known: false, reason: "The host didn't answer." } as const;
  for (const state of [
    { ...none, baseChecks: unread },
    { ...none, headPushedAt: null },
  ])
    expect(await ci(state, NOW + 60 * MINUTE)).toMatchObject({ state: "pending" });
});

test("a workflow that never started is named after ten minutes", async () => {
  const missing = {
    checks: checks(hostCheck("lint", "passed")),
    missingRuns: { known: true, value: [".github/workflows/ci.yml"] },
    headPushedAt: NOW,
  } as const;
  expect(await ci(missing, NOW + 10 * MINUTE)).toEqual({
    state: "pending",
    message:
      "CI didn't report: no pull request run of .github/workflows/ci.yml started within 10 min. Push again or re-run CI.",
  });
});

test("only required checks count where the branch names them", async () => {
  const rules = {
    known: true,
    value: { upToDate: false, queue: false, requiredChecks: ["test", "types"] },
  } as const;
  const all = [
    hostCheck("test", "passed"),
    hostCheck("deploy", "failed"),
    hostCheck("preview", "running"),
    hostCheck("docs", "skipped"),
  ];
  expect(await ci({ rules, checks: checks(...all) })).toEqual({
    state: "pending",
    message:
      "Waiting for checks: types. 1 skipped check counts as passed. deploy failed and isn't required. preview is still running and isn't required.",
  });
  const passed = [...all, hostCheck("types", "passed")];
  expect(await ci({ rules, checks: checks(...passed) })).toEqual({
    state: "green",
    checks: passed,
  });
});

test("another app's check doesn't count beside the repository's own CI", async () => {
  const review = hostCheck("review", "failed", { thirdParty: true });
  expect(await ci({ checks: checks(hostCheck("test", "passed"), review) })).toMatchObject({
    state: "green",
  });
  expect(await ci({ checks: checks(review) })).toMatchObject({ state: "failed" });
});

test("a conflict is told apart from CI, and a moved head gives no result", async () => {
  const { host, remote, head, ref } = await opened();
  remote.conflict = true;
  expect(await readChangeCi(host, ref, head, NOW)).toMatchObject({ conflicts: true });
  const moved = "f".repeat(40);
  remote.branches.set("paws/contract", moved);
  expect(await readChangeCi(host, ref, head, NOW)).toEqual({
    ci: {
      state: "unknown",
      message: `the pull request moved from ${head.slice(0, 7)} to fffffff`,
      moved: true,
    },
    conflicts: false,
  });
});

test("an unreadable answer keeps its retry time, and an outage parks the job", async () => {
  const limited = { known: false, reason: "Too many requests.", retryAt: 5_000 } as const;
  expect(await ci({ checks: limited })).toEqual({
    state: "unknown",
    message: "Too many requests.",
    retryAt: 5_000,
  });
  const { host, head, ref } = await opened();
  const down = withState(host, { checks: { known: false, reason: "The host didn't answer." } });
  down.changes = {
    ...host.changes,
    read: async () => ({ state: "unavailable", message: "The host is down." }),
  };
  await expect(readChangeCi(down, ref, head, NOW)).rejects.toBeInstanceOf(
    RepositoryUnavailableError,
  );
});

test("checks of the main branch are read without a pull request", async () => {
  const { host, remote, repository, runs } = createCiHost();
  const main = remote.branches.get("main")!;
  runs.push({ id: 7, commit: main, branch: "main", jobs: [{ name: "test", state: "failed" }] });
  const read = await host.checks(repository, main);
  expect(read).toMatchObject({ known: true, value: [{ name: "test", state: "failed" }] });
  const { ref, host: changes, head } = await opened();
  const state = await changes.state(ref, head);
  if (state.outcome !== "ready") throw new Error(state.outcome);
  expect(
    judgeChangeCi(
      { ...state.state, checks: checks(hostCheck("test", "failed")), baseChecks: read },
      NOW,
    ),
  ).toMatchObject({ state: "failed", onBase: new Set(["test"]) });
});

const OWN_APP = 7;
const ACTIONS = { slug: "github-actions", databaseId: 15368 };
const OTHER = { slug: "other", databaseId: 8 };
const row = (name: string, conclusion: string | null, app = ACTIONS) => ({
  name,
  conclusion,
  status: conclusion ? "COMPLETED" : "IN_PROGRESS",
  checkSuite: { app },
});
const ownRow = (conclusion: string | null) =>
  row("Paws", conclusion, { slug: "paws", databaseId: OWN_APP });
type Row = ReturnType<typeof row>;

/* Why: Both places that judge CI, each through the GitHub plugin: while the pull request is open, and before the merge. */
async function judged(
  rows: Row[],
  {
    base = [],
    required = {},
    ago = MINUTE,
  }: { base?: Row[]; required?: FakeRequired; ago?: number } = {},
) {
  const runs = createFakeCheckRuns();
  runs.pushedAt[HEAD] = NOW - ago;
  const client: GitHubClient = {
    request: async (request) =>
      request.path === "/graphql"
        ? withChecks(rows, base)
        : (fakeRequiredChecks(request, required) ??
          runs.respond(request) ?? { status: 404, body: {} }),
  };
  const input = {
    client,
    appId: String(OWN_APP),
    now: () => NOW,
    publishedAt: async () => NOW - ago,
  };
  const lane = stateLane(input);
  const open = (await readChangeCi(lane.host, lane.change, HEAD, NOW)).ci;
  return { open, merge: await readMergeReadiness(input) };
}

const green = row("test", "SUCCESS");
const red = row("test", "FAILURE");
const running = row("test", null);

test.each(["SUCCESS", "FAILURE", null])(
  "Paws' own row with the result %p changes no CI decision",
  async (result) => {
    const own = ownRow(result);
    for (const rows of [[green], [red], [running], [green, row("review", "FAILURE", OTHER)], []])
      for (const base of [[], [green], [red]])
        expect(await judged([own, ...rows], { base: [own, ...base] })).toEqual(
          await judged(rows, { base }),
        );
  },
);

test("a repository whose only check is Paws' own waits and merges like one without CI", async () => {
  const own = [ownRow("FAILURE")];
  const required = { protection: ["Paws"] };
  const fresh = await judged(own, { base: own, required });
  expect(fresh).toMatchObject({ open: { state: "pending" }, merge: { outcome: "pending" } });
  expect(fresh).toEqual(await judged([]));
  const waited = await judged(own, { base: own, required, ago: 6 * MINUTE });
  expect(waited).toMatchObject({ open: { state: "green" }, merge: { outcome: "ready" } });
  expect(waited).toEqual(await judged([], { ago: 6 * MINUTE }));
});

test.each<[string, FakeRequired]>([
  ["any App, in branch protection", { protection: ["test", "Paws"] }],
  ["any App, in a ruleset", { rulesets: ["test", "Paws"] }],
  ["Paws' App, in branch protection", { protection: ["test", { context: "Paws", app: OWN_APP }] }],
  ["Paws' App, in a ruleset", { rulesets: ["test", { context: "Paws", app: OWN_APP }] }],
])("a rule that requires Paws from %s isn't waited for", async (_, required) => {
  for (const rows of [[green], [green, ownRow(null)], [green, ownRow("FAILURE")]])
    expect(await judged(rows, { required })).toMatchObject({
      open: { state: "green" },
      merge: { outcome: "ready" },
    });
});

test("a check called Paws from another App counts like any other check", async () => {
  const other = (result: string | null) => row("Paws", result, OTHER);
  const own = ownRow("SUCCESS");
  const failed = { open: { state: "failed" }, merge: { outcome: "ci_failed" } };
  const waiting = { open: { state: "pending" }, merge: { outcome: "pending" } };
  expect(await judged([own, other("FAILURE")])).toMatchObject(failed);
  const any = { protection: ["test", "Paws"] };
  expect(await judged([own, green, other("FAILURE")], { required: any })).toMatchObject(failed);
  expect(await judged([own, green, other(null)], { required: any })).toMatchObject(waiting);
  expect(await judged([own, green], { base: [other("SUCCESS")], required: any })).toMatchObject(
    waiting,
  );
  const both = {
    protection: ["test", { context: "Paws", app: OWN_APP }],
    rulesets: ["Paws"],
  };
  expect(await judged([own, green, other("FAILURE")], { required: both })).toMatchObject(failed);
  expect(await judged([own, green, other(null)], { required: both })).toMatchObject(waiting);
  const named = { rulesets: ["test", { context: "Paws", app: OTHER.databaseId }] };
  expect(await judged([own, green], { required: named })).toMatchObject(waiting);
});

test("the checks of a head leave out Paws' own row and keep the time of its suite", async () => {
  const runs = createFakeCheckRuns({
    [HEAD]: [
      { name: "Paws", app: "paws", appId: OWN_APP, status: "in_progress" },
      { name: "Paws", app: "other", appId: 8, status: "queued" },
      { name: "test", app: "github-actions", status: "completed" },
    ],
  });
  runs.pushedAt[HEAD] = NOW;
  const read = await readHeadCheckRuns({
    client: { request: async (request) => runs.respond(request)! },
    appId: String(OWN_APP),
    owner: "owner",
    repo: "repo",
    head: HEAD,
    tokenProvider: { mode: "token", tokenFor: async () => "token" },
  });
  expect(read).toEqual({
    runs: [
      { name: "Paws", app: "other", status: "queued" },
      { name: "test", app: "github-actions", status: "completed" },
    ],
    pushedAt: NOW,
  });
});

import type { GitHubResponse } from "../../packages/plugin-github/src/host-fault";
import { expect, spyOn, test } from "bun:test";
import { setJournalSink } from "../../src/journal";
import {
  fakeMergeReadiness,
  fakeRequiredChecks,
  fakeWorkflowCheck,
  fakeWorkflowReads,
  type FakeCheckContext,
  type FakeWorkflows,
} from "../../packages/plugin-github/src/github";
import { FakeClock } from "../../src/core";
import { readinessOf, type CiCheckState } from "../../src/merge/readiness";
import { changeState, hostCheck, known } from "./change-state";
import {
  head,
  openThread,
  readMergeReadiness,
  withChecks,
  type ReadinessInput,
} from "./read-readiness";

type Variables = Record<string, unknown>;

function fixture(
  reply: (variables: Variables, read: number) => GitHubResponse,
  required: { protection?: string[]; rulesets?: string[] } = {},
) {
  let sleeps = 0;
  const input = {
    sleep: async (ms: number) => {
      expect(ms).toBe(10_000);
      sleeps++;
    },
    client: {
      async request(request: { method: string; path: string; token: string; body?: unknown }) {
        if (request.path !== "/graphql")
          return fakeRequiredChecks(request, required) ?? { status: 404, body: {} };
        const variables = (request.body as { variables: Variables }).variables;
        expect(variables.head).toBe(head);
        expect(variables.number).toBe(12);
        return reply(variables, sleeps + 1);
      },
    },
  };
  return { input, sleeps: () => sleeps };
}

const run = (name: string, conclusion: string | null): FakeCheckContext => ({
  name,
  conclusion,
  detailsUrl: `https://ci.example/${name}`,
});

async function readOnce(
  reply: (variables: Variables, poll: number) => GitHubResponse,
  required?: { protection?: string[]; rulesets?: string[] },
) {
  let publishedAt: number | null = null;
  const f = fixture((variables, poll) => {
    const response = reply(variables, poll) as GitHubResponse & { publishedAt?: number | null };
    publishedAt = response.publishedAt ?? null;
    return response;
  }, required);
  return readMergeReadiness({ ...f.input, publishedAt: async () => publishedAt });
}

async function readUntilReady({ input }: ReturnType<typeof fixture>) {
  const messages: string[] = [];
  for (;;) {
    const result = await readMergeReadiness(input);
    if (result.outcome !== "pending") return { result, messages };
    if (messages.at(-1) !== result.message) messages.push(result.message);
    await input.sleep(10_000);
  }
}

test("waits for both check runs and legacy statuses on the exact candidate", async () => {
  const f = fixture((_, poll) =>
    withChecks([
      run("build", poll === 1 ? null : "SUCCESS"),
      { context: "legacy", state: "SUCCESS", targetUrl: null },
    ]),
  );
  const { result, messages } = await readUntilReady(f);
  expect(result.outcome).toBe("ready");
  expect(f.sleeps()).toBe(1);
  expect(messages).toEqual(["Waiting for checks: build."]);
});

test("a pending legacy status that branch protection requires keeps the pull request waiting", async () => {
  const result = await readOnce(
    () => withChecks([run("build", "SUCCESS"), { context: "legacy", state: "PENDING" }]),
    { protection: ["legacy"] },
  );
  expect(result).toMatchObject({ outcome: "pending", message: "Waiting for checks: legacy." });
});

const actions = (name: string, conclusion: string | null): FakeCheckContext => ({
  ...run(name, conclusion),
  checkSuite: { app: { slug: "github-actions" } },
});
const cloudflare = (conclusion: string | null): FakeCheckContext => ({
  ...run("Cloudflare Pages", conclusion),
  checkSuite: { app: { slug: "cloudflare-workers-and-pages" } },
});

test("a pending third-party check that isn't required doesn't hold green Actions checks", async () => {
  const result = await readOnce(() =>
    withChecks([
      actions("acme / test", "SUCCESS"),
      actions("acme / lint", "SUCCESS"),
      cloudflare(null),
    ]),
  );
  expect(result).toMatchObject({
    outcome: "ready",
    message:
      "CI passed and all review threads are resolved. Cloudflare Pages is still running and isn't required.",
  });
  expect(result.passed?.map((check) => [check.name, check.conclusion])).toEqual([
    ["acme / test", "SUCCESS"],
    ["acme / lint", "SUCCESS"],
    ["Cloudflare Pages", ""],
  ]);
});

test("a pending third-party check that branch protection requires holds the merge", async () => {
  const result = await readOnce(
    () => withChecks([actions("acme / test", "SUCCESS"), cloudflare(null)]),
    { rulesets: ["Cloudflare Pages"] },
  );
  expect(result).toMatchObject({
    outcome: "pending",
    message: "Waiting for checks: Cloudflare Pages.",
  });
});

test("a pending plain status that isn't required doesn't hold the merge", async () => {
  const result = await readOnce(() =>
    withChecks([actions("acme / test", "SUCCESS"), { context: "acme/preview", state: "PENDING" }]),
  );
  expect(result).toMatchObject({
    outcome: "ready",
    message:
      "CI passed and all review threads are resolved. acme/preview is still running and isn't required.",
  });
});

test("a failed third-party check that isn't required doesn't fail CI; a failed Actions check does", async () => {
  const optional = await readOnce(() =>
    withChecks([
      actions("acme / test", "SUCCESS"),
      cloudflare("FAILURE"),
      { context: "acme/preview", state: "ERROR" },
    ]),
  );
  expect(optional).toMatchObject({
    outcome: "ready",
    message:
      "CI passed and all review threads are resolved. Cloudflare Pages, acme/preview failed and aren't required.",
  });
  const required = await readOnce(
    () => withChecks([actions("acme / test", "SUCCESS"), cloudflare("FAILURE")]),
    { protection: ["Cloudflare Pages"] },
  );
  expect(required.failedChecks?.map((check) => check.name)).toEqual(["Cloudflare Pages"]);
  const actionsFailed = await readOnce(() =>
    withChecks([actions("acme / test", "FAILURE"), cloudflare(null)]),
  );
  expect(actionsFailed.outcome).toBe("ci_failed");
  expect(actionsFailed.failedChecks?.map((check) => check.name)).toEqual(["acme / test"]);
});

test("a pending Actions check still waits, and names the optional check beside it", async () => {
  const result = await readOnce(() => withChecks([actions("acme / test", null), cloudflare(null)]));
  expect(result).toMatchObject({
    outcome: "pending",
    message:
      "Waiting for checks: acme / test. Cloudflare Pages is still running and isn't required.",
  });
});

test("when a third-party app is the only CI and nothing is required, its checks keep holding the merge", async () => {
  const result = await readOnce(() => withChecks([cloudflare(null)]));
  expect(result).toMatchObject({
    outcome: "pending",
    message: "Waiting for checks: Cloudflare Pages.",
  });
  const failed = await readOnce(() => withChecks([{ context: "acme/ci", state: "FAILURE" }]));
  expect(failed.outcome).toBe("ci_failed");
});

test("a failed Actions check that required checks leave out doesn't fail CI", async () => {
  const result = await readOnce(
    () => withChecks([actions("build", "SUCCESS"), actions("safe_outputs", "FAILURE")]),
    { protection: ["build"] },
  );
  expect(result).toMatchObject({
    outcome: "ready",
    message:
      "CI passed and all review threads are resolved. safe_outputs failed and isn't required.",
  });
  const build = await readOnce(
    () => withChecks([actions("build", "FAILURE"), actions("safe_outputs", "FAILURE")]),
    { rulesets: ["build"] },
  );
  expect(build.outcome).toBe("ci_failed");
  expect(build.failedChecks?.map((check) => check.name)).toEqual(["build"]);
  const waiting = await readOnce(
    () => withChecks([actions("lint", "SUCCESS"), actions("safe_outputs", "FAILURE")]),
    { protection: ["build"] },
  );
  expect(waiting).toMatchObject({
    outcome: "pending",
    message: "Waiting for checks: build. safe_outputs failed and isn't required.",
  });
});

test("with no required checks configured, a failed Actions check still fails CI", async () => {
  const result = await readOnce(() =>
    withChecks([actions("build", "SUCCESS"), actions("safe_outputs", "FAILURE")]),
  );
  expect(result.outcome).toBe("ci_failed");
  expect(result.failedChecks?.map((check) => check.name)).toEqual(["safe_outputs"]);
});

test("a required check that registers after the others went green holds the merge until it reports", async () => {
  const base = [run("build", "SUCCESS"), run("Cloudflare Pages", "SUCCESS")];
  const f = fixture(
    (_, poll) =>
      withChecks(
        poll === 1
          ? [run("build", "SUCCESS")]
          : poll === 2
            ? [run("build", "SUCCESS"), run("Cloudflare Pages", null)]
            : [run("build", "SUCCESS"), run("Cloudflare Pages", "SUCCESS")],
        base,
      ),
    { protection: ["Cloudflare Pages"] },
  );
  const { result, messages } = await readUntilReady(f);
  expect(result.outcome).toBe("ready");
  expect(f.sleeps()).toBe(2);
  expect(messages).toEqual(["Waiting for checks: Cloudflare Pages."]);
});

for (const source of ["protection", "rulesets"] as const) {
  test(`waits for a required check from ${source} that has not reported`, async () => {
    const result = await readOnce(() => withChecks([run("build", "SUCCESS")]), {
      [source]: ["deploy preview"],
    });
    expect(result).toMatchObject({
      outcome: "pending",
      message: "Waiting for checks: deploy preview.",
    });
  });
}

test("a required check that reported green lets the merge through", async () => {
  const result = await readOnce(
    () => withChecks([run("build", "SUCCESS"), run("deploy preview", "SUCCESS")]),
    { protection: ["build"], rulesets: ["deploy preview"] },
  );
  expect(result.outcome).toBe("ready");
});

for (const conclusion of ["STALE", "ACTION_REQUIRED"]) {
  test(`${conclusion} is not green`, async () => {
    const result = await readOnce(() =>
      withChecks([run("build", "SUCCESS"), run("lint", conclusion)]),
    );
    expect(result).toMatchObject({ outcome: "pending", message: "Waiting for checks: lint." });
  });
}

for (const [label, base] of [
  ["was skipped", [run("release", "SKIPPED")]],
  ["ran", [run("release", "SUCCESS")]],
  ["did not report", []],
] as const) {
  test(`SKIPPED is green when the check ${label} on the base head`, async () => {
    const result = await readOnce(() =>
      withChecks([run("build", "SUCCESS"), run("release", "SKIPPED")], [...base]),
    );
    expect(result.outcome).toBe("ready");
  });
}

test("reads every check context page past the first 100 on the head and the base", async () => {
  const seen: Variables[] = [];
  const head100 = Array.from({ length: 100 }, (_, i) => run(`check-${i}`, "SUCCESS"));
  const base100 = Array.from({ length: 100 }, (_, i) => run(`check-${i}`, "SUCCESS"));
  const result = await readOnce((variables) => {
    seen.push(variables);
    const body = fakeMergeReadiness(head);
    const checks = body.data.repository.object.statusCheckRollup.contexts;
    const base = body.data.repository.pullRequest.baseRef.target.statusCheckRollup.contexts;
    checks.nodes = variables.checksCursor === null ? head100 : [run("check-100", "FAILURE")];
    checks.pageInfo = {
      hasNextPage: variables.checksCursor === null,
      endCursor: variables.checksCursor === null ? "checks-2" : null,
    };
    base.nodes = variables.baseChecksCursor === null ? base100 : [run("late-on-base", "SUCCESS")];
    base.pageInfo = {
      hasNextPage: variables.baseChecksCursor === null,
      endCursor: variables.baseChecksCursor === null ? "base-2" : null,
    };
    return { status: 200, body };
  });
  expect(result.outcome).toBe("ci_failed");
  expect(result.failedChecks).toEqual([
    { name: "check-100", url: "https://ci.example/check-100", logTail: null, failsOnBase: false },
  ]);
  expect(result.checks).toHaveLength(101);
  expect(seen.map((v) => [v.checksCursor, v.baseChecksCursor, v.readThreads])).toEqual([
    [null, null, true],
    ["checks-2", "base-2", false],
  ]);
});

test("a failure on the base head's second page marks the candidate's failure as failing on base", async () => {
  const result = await readOnce((variables) => {
    const body = fakeMergeReadiness(head);
    body.data.repository.object.statusCheckRollup.contexts.nodes = [run("e2e", "FAILURE")];
    const base = body.data.repository.pullRequest.baseRef.target.statusCheckRollup.contexts;
    base.nodes =
      variables.baseChecksCursor === null ? [run("ci", "SUCCESS")] : [run("e2e", "FAILURE")];
    base.pageInfo = {
      hasNextPage: variables.baseChecksCursor === null,
      endCursor: variables.baseChecksCursor === null ? "base-2" : null,
    };
    return { status: 200, body };
  });
  expect(result.outcome).toBe("ci_failed");
  expect(result.failedChecks?.map((check) => [check.name, check.failsOnBase])).toEqual([
    ["e2e", true],
  ]);
});

const named = (prefix: string, count: number, conclusion: string | null) =>
  Array.from({ length: count }, (_, i) => run(`${prefix}-${i}`, conclusion));
const pathFilteredPull = () => [...named("app", 10, "SUCCESS"), ...named("lib", 40, "SKIPPED")];
const pathFilteredMain = () => [
  ...named("app", 10, "SUCCESS"),
  ...named("lib", 30, "SUCCESS"),
  ...named("sql", 20, "SUCCESS"),
];

test("in a path-filtered monorepo, checks that ran only on main and checks skipped on the pull request do not block", async () => {
  const result = await readOnce(() => withChecks(pathFilteredPull(), pathFilteredMain()));
  expect(result.outcome).toBe("ready");
  expect(result.message).toContain("40 skipped checks count as passed");
});

test("in a path-filtered monorepo, a required check that has not reported keeps the merge waiting and is named", async () => {
  const result = await readOnce(() => withChecks(pathFilteredPull(), pathFilteredMain()), {
    protection: ["deploy"],
  });
  expect(result).toMatchObject({
    outcome: "pending",
    message: "Waiting for checks: deploy. 40 skipped checks count as passed.",
  });
});

test("in a path-filtered monorepo, a failed check still fails CI and is compared with main", async () => {
  const result = await readOnce(() =>
    withChecks(
      [...pathFilteredPull(), run("app-x", "FAILURE")],
      [...pathFilteredMain(), run("app-x", "FAILURE")],
    ),
  );
  expect(result.outcome).toBe("ci_failed");
  expect(result.failedChecks?.map((check) => [check.name, check.failsOnBase])).toEqual([
    ["app-x", true],
  ]);
});

test("NEUTRAL is green", async () => {
  const result = await readOnce(() =>
    withChecks([run("build", "SUCCESS"), run("lint", "NEUTRAL")]),
  );
  expect(result).toMatchObject({
    outcome: "ready",
    message: "CI passed and all review threads are resolved. 1 skipped check counts as passed.",
  });
});

test("a check that is still running keeps the merge waiting, even when nothing is required", async () => {
  const result = await readOnce(() =>
    withChecks([run("build", "SUCCESS"), run("e2e", null)], pathFilteredMain()),
  );
  expect(result).toMatchObject({ outcome: "pending", message: "Waiting for checks: e2e." });
});

function noCi(pushedAt: string | null, baseChecks: FakeCheckContext[] = []) {
  const response = withChecks([], baseChecks);
  return { ...response, publishedAt: pushedAt === null ? null : Date.parse(pushedAt) };
}

test("only a published head without CI on either branch schedules a five-minute recheck", () => {
  const clock = new FakeClock(1000);
  const publishedAt = clock.now();
  const readChecks = (baseHasCi = false) =>
    readinessOf({
      state: changeState({
        checks: known([]),
        baseChecks: known(baseHasCi ? [hostCheck("linux", "passed")] : []),
      }),
      publishedAt,
      now: clock.now(),
    });
  clock.advance(5 * 60_000 - 1);
  expect(readChecks()).toMatchObject({ outcome: "pending", recheckAt: publishedAt + 5 * 60_000 });
  expect(readChecks(true).recheckAt).toBeUndefined();
  clock.advance(1);
  expect(readChecks().outcome).toBe("ready");
  expect(readChecks(true).outcome).toBe("pending");
});

test("no checks and none required is ready after five minutes without CI on main", async () => {
  const result = await readOnce(() => noCi(new Date(Date.now() - 6 * 60_000).toISOString()));
  expect(result).toEqual({
    outcome: "ready",
    message: "No CI on this repository: no checks on the candidate or on main, and none required.",
    passed: [],
  });
});

test("no checks and no required checks waits when pushed one minute ago", async () => {
  const result = await readOnce(() => noCi(new Date(Date.now() - 60_000).toISOString()));
  expect(result).toMatchObject({
    outcome: "pending",
    message: "Waiting for CI on the candidate commit.",
  });
});

test("no candidate checks still waits when the base head has a check", async () => {
  const result = await readOnce(() =>
    noCi(new Date(Date.now() - 6 * 60_000).toISOString(), [run("acme / test", "SUCCESS")]),
  );
  expect(result).toMatchObject({
    outcome: "pending",
    message: "Waiting for CI on the candidate commit.",
  });
});

const unreadableLists: [string, FakeCheckContext[]][] = [
  ["an empty entry beside a passed check", [run("build", "SUCCESS"), null]],
  [
    "a failed check without a name beside a passed one",
    [run("build", "SUCCESS"), { conclusion: "FAILURE", detailsUrl: null }],
  ],
  ["only an empty entry", [null]],
];

for (const [list, nodes] of unreadableLists)
  for (const side of ["candidate", "base branch"] as const)
    test(`${list} on the ${side} blocks the merge, even six minutes after publishing`, async () => {
      const result = await readOnce(() => ({
        ...(side === "candidate" ? withChecks(nodes) : withChecks([], nodes)),
        publishedAt: Date.now() - 6 * 60_000,
      }));
      expect(result).toEqual({
        outcome: "blocked",
        why: "unreadable",
        message: "could not read GitHub CI and review threads",
      });
    });

for (const side of ["candidate", "base branch"] as const)
  test(`an empty entry on the second page of the ${side}'s checks blocks the merge`, async () => {
    const result = await readOnce((variables) => {
      const second = variables[side === "candidate" ? "checksCursor" : "baseChecksCursor"];
      const nodes = second === "page-2" ? [null] : [run("build", "SUCCESS")];
      const response =
        side === "candidate" ? withChecks(nodes) : withChecks([run("build", "SUCCESS")], nodes);
      const { object, pullRequest } = response.body.data.repository;
      const { contexts } = (side === "candidate" ? object : pullRequest.baseRef.target)
        .statusCheckRollup;
      if (second !== "page-2") contexts.pageInfo = { hasNextPage: true, endCursor: "page-2" };
      return response;
    });
    expect(result).toEqual({
      outcome: "blocked",
      why: "unreadable",
      message: "could not read GitHub CI and review threads",
    });
  });

test("no checks still waits for a required check", async () => {
  const result = await readOnce(() => noCi(new Date(Date.now() - 6 * 60_000).toISOString()), {
    protection: ["acme / test"],
  });
  expect(result).toMatchObject({ outcome: "pending", message: "Waiting for checks: acme / test." });
});

test("no CI stays pending when push time is missing, invalid or in the future", async () => {
  for (const pushedAt of [null, "invalid", new Date(Date.now() + 60_000).toISOString()]) {
    expect(await readOnce(() => noCi(pushedAt))).toEqual({
      outcome: "pending",
      checks: [],
      missingChecks: ["any CI check"],
      noChecks: true,
      message: "Waiting for CI on the candidate commit.",
    });
  }
});

test("no CI still waits for unresolved review threads", async () => {
  const result = await readOnce(() => {
    const response = noCi(new Date(Date.now() - 6 * 60_000).toISOString());
    response.body.data.repository.pullRequest.reviewThreads.nodes = [openThread("r1")];
    return response;
  });
  expect(result).toMatchObject({ outcome: "pending", unresolvedThreads: 1 });
});

test("the thread wait names each open thread's link", async () => {
  const url = "https://github.com/o/r/pull/1#discussion_r9";
  const result = await readOnce(() => {
    const response = noCi(new Date(Date.now() - 6 * 60_000).toISOString());
    response.body.data.repository.pullRequest.reviewThreads.nodes = [
      { ...openThread("r1"), isResolved: true },
      openThread("r2", {
        totalCount: 1,
        nodes: [{ author: { login: "cursor" }, body: "bug", url }],
      }),
    ];
    return response;
  });
  expect(result).toMatchObject({
    outcome: "pending",
    unresolvedThreads: 1,
    message: `Waiting for 1 unresolved review thread: ${url}`,
  });
});

test("an unresolved thread holds the merge unless all its comments are Paws's own", async () => {
  const bot = { author: { login: "paws-arcade" }, body: "noted" };
  const person = { author: { login: "octocat" }, body: "please fix" };
  const cases = [
    { nodes: [bot, bot], totalCount: 2, unresolved: undefined },
    { nodes: [bot, person], totalCount: 2, unresolved: 1 },
    { nodes: Array.from({ length: 100 }, () => bot), totalCount: 101, unresolved: 1 },
  ];
  for (const { nodes, totalCount, unresolved } of cases) {
    const f = fixture(() => {
      const response = noCi(new Date(Date.now() - 6 * 60_000).toISOString());
      response.body.data.repository.pullRequest.reviewThreads.nodes = [
        openThread("r1", { totalCount, nodes }),
      ];
      return response;
    });
    const result = await readMergeReadiness({
      ...f.input,
      publishedAt: async () => Date.now() - 6 * 60_000,
      ownComment: (comment) => comment.author === "paws-arcade",
    });
    expect(result.unresolvedThreads).toBe(unresolved);
    expect(result.outcome).toBe(unresolved === undefined ? "ready" : "pending");
  }
});

test("a failing check names the checks still running for the lane to wait", async () => {
  for (const conclusion of ["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "STARTUP_FAILURE"]) {
    const result = await readOnce(() =>
      withChecks([
        run("build", conclusion),
        run("lint", null),
        { context: "legacy", state: "SUCCESS", targetUrl: null },
      ]),
    );
    const ci = (name: string, state: CiCheckState) => ({
      name,
      state,
      url: name === "legacy" ? null : `https://ci.example/${name}`,
      startedAt: null,
      completedAt: null,
      logTail: null,
      logSource: null,
    });
    expect(result).toMatchObject({
      outcome: "ci_failed",
      message: "CI failed: build; waiting for lint to finish (up to 20 min)",
      waitingChecks: [{ name: "lint", url: "https://ci.example/lint" }],
      failedChecks: [
        { name: "build", url: "https://ci.example/build", logTail: null, failsOnBase: false },
      ],
      checks: [ci("build", "failed"), ci("lint", "running"), ci("legacy", "passed")],
      checksForWait: [
        { ...ci("build", "failed"), required: false },
        { ...ci("lint", "running"), state: "queued", required: false },
        { ...ci("legacy", "passed"), required: false },
      ],
      ...(conclusion === "TIMED_OUT" || conclusion === "CANCELLED" ? { onlyCancelled: true } : {}),
    });
  }
  const status = await readOnce(() =>
    withChecks([{ context: "legacy", state: "ERROR", targetUrl: "https://ci.example/legacy" }]),
  );
  expect(status.failedChecks).toEqual([
    { name: "legacy", url: "https://ci.example/legacy", logTail: null, failsOnBase: false },
  ]);
});

test("a failing check that also fails on the base head is marked so", async () => {
  const result = await readOnce(() =>
    withChecks(
      [run("build", "FAILURE"), run("lint", "FAILURE")],
      [run("build", "FAILURE"), run("lint", "SUCCESS")],
    ),
  );
  expect(result.failedChecks?.map((check) => [check.name, check.failsOnBase])).toEqual([
    ["build", true],
    ["lint", false],
  ]);
});

const acmeRun = (
  name: string,
  conclusion: string,
  runId: number,
  startedAt: string | null,
  completedAt: string | null = null,
): FakeCheckContext => ({
  name,
  conclusion,
  detailsUrl: `https://github.com/acme/monorepo/actions/runs/${runId}/job/${runId + 1}`,
  startedAt,
  completedAt,
});

test("a run cancelled by a later run of the same check does not fail CI", async () => {
  const result = await readOnce(() =>
    withChecks([
      acmeRun("Linear task linked", "SUCCESS", 42077223298, "2026-11-05T17:30:00Z"),
      acmeRun("PR title type", "SUCCESS", 42077223434, "2026-11-05T17:30:00Z"),
      acmeRun("Linear task linked", "CANCELLED", 42077289619, "2026-11-05T17:31:00Z"),
      acmeRun("PR title type", "CANCELLED", 42077289831, "2026-11-05T17:31:00Z"),
      acmeRun("Linear task linked", "SUCCESS", 42077318675, "2026-11-05T17:32:00Z"),
      acmeRun("PR title type", "SUCCESS", 42077318471, "2026-11-05T17:32:00Z"),
    ]),
  );
  expect(result.outcome).toBe("ready");
  expect(result.passed?.map((check) => check.url)).toEqual([
    "https://github.com/acme/monorepo/actions/runs/42077318675/job/42077318676",
    "https://github.com/acme/monorepo/actions/runs/42077318471/job/42077318472",
  ]);
});

test("a later failure of a check that passed fails CI with its name", async () => {
  const result = await readOnce(() =>
    withChecks([
      acmeRun("PR title type", "SUCCESS", 1, "2026-11-05T17:30:00Z"),
      acmeRun("PR title type", "FAILURE", 2, "2026-11-05T17:31:00Z"),
    ]),
  );
  expect(result.outcome).toBe("ci_failed");
  expect(result.failedChecks?.map((check) => [check.name, check.url])).toEqual([
    ["PR title type", "https://github.com/acme/monorepo/actions/runs/2/job/3"],
  ]);
  expect(result.checks).toHaveLength(1);
});

test("a failure followed by a later success of the same check is ready, by start, completion or list order", async () => {
  for (const [failed, passed] of [
    [
      ["2026-11-05T17:32:00Z", null],
      ["2026-11-05T17:33:00Z", null],
    ],
    [
      [null, "2026-11-05T17:32:00Z"],
      [null, "2026-11-05T17:33:00Z"],
    ],
    [
      [null, null],
      [null, null],
    ],
  ] as const) {
    const result = await readOnce(() =>
      withChecks([
        acmeRun("Linear task linked", "FAILURE", 1, failed[0], failed[1]),
        acmeRun("Linear task linked", "SUCCESS", 2, passed[0], passed[1]),
      ]),
    );
    expect(result.outcome).toBe("ready");
  }
  const reversed = await readOnce(() =>
    withChecks([
      acmeRun("Linear task linked", "SUCCESS", 2, "2026-11-05T17:33:00Z"),
      acmeRun("Linear task linked", "FAILURE", 1, "2026-11-05T17:32:00Z"),
    ]),
  );
  expect(reversed.outcome).toBe("ready");
});

test("a cancelled run that is the only and latest run of its check still fails CI as only cancelled", async () => {
  const result = await readOnce(() =>
    withChecks([
      acmeRun("PR title type", "SUCCESS", 1, "2026-11-05T19:00:00Z"),
      acmeRun("PR title type", "CANCELLED", 2, "2026-11-05T19:01:00Z"),
      acmeRun("Linear task linked", "CANCELLED", 3, "2026-11-05T19:01:00Z"),
    ]),
  );
  expect(result).toMatchObject({ outcome: "ci_failed", onlyCancelled: true });
  expect(result.failedChecks?.map((check) => check.name)).toEqual([
    "PR title type",
    "Linear task linked",
  ]);
});

test("failsOnBase reads the latest run of each check on the base head", async () => {
  const result = await readOnce(() =>
    withChecks(
      [run("build", "FAILURE"), run("lint", "FAILURE")],
      [
        acmeRun("build", "FAILURE", 1, "2026-11-05T17:30:00Z"),
        acmeRun("build", "SUCCESS", 2, "2026-11-05T17:31:00Z"),
        acmeRun("lint", "SUCCESS", 3, "2026-11-05T17:30:00Z"),
        acmeRun("lint", "FAILURE", 4, "2026-11-05T17:31:00Z"),
      ],
    ),
  );
  expect(result.failedChecks?.map((check) => [check.name, check.failsOnBase])).toEqual([
    ["build", false],
    ["lint", true],
  ]);
});

test("unreadable required checks block instead of merging", async () => {
  const f = fixture(() =>
    withChecks([actions("build", "SUCCESS"), actions("safe_outputs", "FAILURE")]),
  );
  const result = await readMergeReadiness({
    ...f.input,
    client: {
      async request(request) {
        if (request.path.includes("/rules/branches/")) return { status: 403, body: {} };
        return f.input.client.request(request);
      },
    },
  });
  expect(result).toEqual({
    outcome: "blocked",
    why: "unreadable",
    message: "could not read GitHub CI and review threads",
  });
  expect(f.sleeps()).toBe(2);
});

test("reads every review thread page and waits until unresolved threads are resolved", async () => {
  const cursors: unknown[] = [];
  const f = fixture((variables, poll) => {
    const cursor = variables.threadsCursor;
    cursors.push(cursor);
    const response = withChecks([run("build", "SUCCESS")]);
    const threads = response.body.data.repository.pullRequest.reviewThreads;
    threads.nodes = [{ ...openThread("r1"), isResolved: cursor === null || poll > 1 }];
    threads.pageInfo = {
      hasNextPage: cursor === null,
      endCursor: cursor === null ? "page-2" : null,
    };
    return response;
  });
  const { result } = await readUntilReady(f);
  expect(result.outcome).toBe("ready");
  expect(cursors).toEqual([null, "page-2", null, "page-2"]);
  expect(f.sleeps()).toBe(1);
});

for (const scenario of [
  "GraphQL errors",
  "null thread",
  "repeated cursor",
  "missing cursor",
  "exception",
]) {
  test(`blocks unreadable merge gates: ${scenario}`, async () => {
    const f = fixture(() => {
      const body = fakeMergeReadiness(head);
      if (scenario === "exception") throw new Error("synthetic-token-must-not-be-logged");
      if (scenario === "GraphQL errors")
        return { status: 200, body: { ...body, errors: [{ message: "forbidden" }] } };
      if (scenario === "null thread")
        return {
          status: 200,
          body: {
            data: {
              repository: {
                ...body.data.repository,
                pullRequest: {
                  ...body.data.repository.pullRequest,
                  reviewThreads: {
                    nodes: [null],
                    pageInfo: { hasNextPage: false, endCursor: null },
                  },
                },
              },
            },
          },
        };
      body.data.repository.pullRequest.reviewThreads.pageInfo = {
        hasNextPage: true,
        endCursor: scenario === "missing cursor" ? null : "page-2",
      };
      return { status: 200, body };
    });
    const result = await readMergeReadiness(f.input);
    expect(result.outcome).toBe("blocked");
    expect(result.message).not.toContain("synthetic-token");
    expect(f.sleeps()).toBe(2);
  });
}

test("a check whose app another organization's IP allow list hides is still read", async () => {
  const f = fixture(() => {
    const body = fakeMergeReadiness(head);
    return {
      status: 200,
      body: {
        ...body,
        errors: [
          {
            type: "FORBIDDEN",
            path: [
              "repository",
              "object",
              "statusCheckRollup",
              "contexts",
              "nodes",
              0,
              "checkSuite",
              "app",
            ],
            extensions: { saml_failure: false, ip_allow_list_failure: true },
            message: "the `acme-tools` organization has an IP allow list enabled",
          },
        ],
      },
    };
  });
  expect((await readMergeReadiness(f.input)).outcome).toBe("ready");
});

test("a check refused as a whole still blocks the merge", async () => {
  const f = fixture(() => {
    const body = fakeMergeReadiness(head);
    return {
      status: 200,
      body: {
        ...body,
        errors: [
          {
            type: "FORBIDDEN",
            path: ["repository", "object", "statusCheckRollup", "contexts", "nodes", 0],
            extensions: { saml_failure: false, ip_allow_list_failure: false },
            message: "Resource not accessible by integration",
          },
        ],
      },
    };
  });
  expect((await readMergeReadiness(f.input)).outcome).toBe("blocked");
});

test("a failed read right after the pull request opens is retried", async () => {
  const f = fixture((_, poll) => {
    if (poll === 1) throw new Error("GitHub GraphQL unavailable");
    return { status: 200, body: fakeMergeReadiness(head) };
  });
  const result = await readMergeReadiness(f.input);
  expect(result.outcome).toBe("ready");
  expect(f.sleeps()).toBe(1);
});

test("a malformed 200 logs the invalid path and top-level keys without response values", async () => {
  const f = fixture(() => ({
    status: 200,
    body: { data: { repository: "unexpected value" }, extensions: "private value" },
  }));
  const logged = spyOn(console, "error").mockImplementation(() => {});
  try {
    expect((await readMergeReadiness(f.input)).outcome).toBe("blocked");
    expect(logged.mock.calls[0]).toEqual([
      'GitHub readiness read failed: status 200, unexpected response shape at "data.repository", top-level keys ["data","extensions"]',
    ]);
  } finally {
    logged.mockRestore();
  }
});

test("a failed read logs the error message with GitHub tokens redacted", async () => {
  const token = `ghs_${"a".repeat(36)}`;
  const f = fixture(() => {
    throw new Error(`The Linear publication was superseded. ${token}`);
  });
  const logged: string[] = [];
  const restore = setJournalSink((line) => logged.push(line));
  try {
    await readMergeReadiness(f.input);
  } finally {
    restore();
  }
  expect(logged[0]).toContain("The Linear publication was superseded.");
  expect(logged.join("\n")).not.toContain(token);
});

test("an error while minting the token is asked again, whatever it says", async () => {
  const f = fixture(() => withChecks([run("build", "SUCCESS")]));
  let limited = true;
  const token = async () => {
    if (limited) throw new Error("Linear GraphQL: RATELIMITED");
    return "synthetic-token-after-reset";
  };
  expect(await readMergeReadiness({ ...f.input, token })).toMatchObject({
    outcome: "blocked",
    why: "unreadable",
  });
  limited = false;
  expect((await readMergeReadiness({ ...f.input, token })).outcome).toBe("ready");
});

const ACTIONS_LOG = [
  "2026-10-22T10:00:00.0000000Z ##[group]Run bun test",
  "2026-10-22T10:00:01.0000000Z bun test v1.4.2",
  "2026-10-22T10:00:01.1000000Z ##[endgroup]",
  "2026-10-22T10:00:02.0000000Z \u001b[31m✗\u001b[0m lists a draining runner's sessions",
  "2026-10-22T10:00:02.1000000Z  1 fail",
  "2026-10-22T10:00:03.0000000Z ##[error]Process completed with exit code 1.",
  "2026-10-22T10:00:04.0000000Z Post job cleanup.",
  "",
].join("\n");

const actionsJob = (job: number) => `https://github.com/owner/repo/actions/runs/900/job/${job}`;

test("a failing Actions check carries the tail of its job log; another has none", async () => {
  const logReads: { path: string; token: string; accept?: string }[] = [];
  const f = fixture(
    () =>
      withChecks([
        {
          ...run("check / test", "FAILURE"),
          detailsUrl: actionsJob(4242),
          startedAt: "2026-10-22T10:00:00Z",
          completedAt: "2026-10-22T10:04:51Z",
          databaseId: 4242,
          checkSuite: { app: { slug: "github-actions" } },
        },
        {
          ...run("external", "FAILURE"),
          checkSuite: { app: { slug: "cloudflare-pages" } },
        },
        {
          ...run("check / lint", "SUCCESS"),
          detailsUrl: actionsJob(7),
          databaseId: 7,
          checkSuite: { app: { slug: "github-actions" } },
        },
        run("CodeQL", null),
      ]),
    { protection: ["external", "check / test"] },
  );
  const client = f.input.client;
  const result = await readMergeReadiness({
    ...f.input,
    client: {
      async request(request) {
        if (request.path.includes("/actions/jobs/")) {
          logReads.push({ path: request.path, token: request.token, accept: request.accept });
          return { status: 200, body: ACTIONS_LOG };
        }
        return client.request(request);
      },
    },
  });
  expect(logReads).toEqual([
    {
      path: "/repos/owner/repo/actions/jobs/4242/logs",
      token: "synthetic-token",
      accept: "text",
    },
  ]);
  expect(result.outcome).toBe("ci_failed");
  const tail = [
    "bun test v1.4.2",
    "✗ lists a draining runner's sessions",
    " 1 fail",
    "##[error]Process completed with exit code 1.",
  ].join("\n");
  expect(result.failedChecks).toEqual([
    {
      name: "check / test",
      url: actionsJob(4242),
      logTail: tail,
      failsOnBase: false,
    },
    {
      name: "external",
      url: "https://ci.example/external",
      logTail: null,
      failsOnBase: false,
    },
  ]);
  expect(result.checks?.map((check) => [check.name, check.state, check.logSource])).toEqual([
    ["check / test", "failed", "actions"],
    ["external", "failed", null],
    ["check / lint", "passed", null],
    ["CodeQL", "running", null],
  ]);
  expect(result.checks?.[0]).toMatchObject({
    startedAt: "2026-10-22T10:00:00.000Z",
    completedAt: "2026-10-22T10:04:51.000Z",
  });
});

test("an unreadable Actions log leaves the failed check without one", async () => {
  const f = fixture(() =>
    withChecks([
      {
        ...run("test", "FAILURE"),
        detailsUrl: actionsJob(1),
        databaseId: 1,
        checkSuite: { app: { slug: "github-actions" } },
      },
    ]),
  );
  const result = await readMergeReadiness({
    ...f.input,
    client: {
      async request(request) {
        if (request.path.includes("/actions/jobs/")) return { status: 403, body: "" };
        return f.input.client.request(request);
      },
    },
  });
  expect(result.outcome).toBe("ci_failed");
  expect(result.failedChecks?.[0]?.logTail).toBe(null);
  expect(result.checks?.[0]?.logSource).toBe(null);
});

const ciPath = ".github/workflows/ci.yml";
const testJob = "lint, format, types, test, dashboard build";
const ciYml = {
  files: { [ciPath]: "on:\n  push:\n    branches: [main, 'paws-ci/**']\n  pull_request:\n" },
};
const push = fakeWorkflowCheck(testJob, "push", "SUCCESS");
function read(checks: FakeCheckContext[], workflows: FakeWorkflows, createdAt = new Date()) {
  return readMergeReadiness({
    createdAt: createdAt.toISOString(),
    publishedAt: async () => Date.now() - 4 * 60 * 60_000,
    client: {
      async request(request) {
        if (request.path === "/graphql") {
          const response = withChecks(checks);
          response.body.data.repository.pullRequest.createdAt = createdAt.toISOString();
          return response;
        }
        return (
          fakeRequiredChecks(request, { rulesets: [testJob] }) ??
          fakeWorkflowReads(request, workflows) ?? { status: 404, body: {} }
        );
      },
    },
  });
}

test("pull request triggers apply branch filters on the base", async () => {
  for (const [filters, outcome] of [
    ["", "pending"],
    ["{branches: [develop]}", "ready"],
    ["{branches-ignore: [main]}", "ready"],
    ["{branches: ['**', '!main']}", "ready"],
    ["{branches: ['**', '!main', main]}", "pending"],
  ] as const) {
    const files = { [ciPath]: `on:\n  push:\n  pull_request_target: ${filters}\n` };
    expect((await read([push], { files })).outcome).toBe(outcome);
  }
  expect((await read([push], ciYml, new Date(Date.now() - 11 * 60_000))).pullRunMissing).toBe(true);
});

test("CI configuration is cached per base and failed reads are retried", async () => {
  const { body: response } = withChecks([push]);
  const calls: string[] = [];
  let fail = "/rules/branches/";
  const input: ReadinessInput = {
    client: {
      async request(request) {
        if (request.path === "/graphql") return { status: 200, body: response };
        calls.push(request.path);
        if (fail && request.path.includes(fail)) return { status: 503, body: {} };
        return (
          fakeRequiredChecks(request, { rulesets: [testJob] }) ??
          fakeWorkflowReads(request, ciYml) ?? { status: 404, body: {} }
        );
      },
    },
  };
  const count = (part: string) => calls.filter((call) => call.includes(part)).length;
  for (const next of ["/contents/", ""]) {
    expect((await readMergeReadiness(input)).outcome).toBe("blocked");
    fail = next;
  }
  for (let i = 0; i < 2; i++) expect((await readMergeReadiness(input)).outcome).toBe("pending");
  const reads = count("/contents/");
  expect((await readMergeReadiness(input)).outcome).toBe("pending");
  expect(count("/contents/")).toBe(reads);
  input.main = "c".repeat(40);
  response.data.repository.pullRequest.baseRef.target.oid = input.main;
  await readMergeReadiness(input);
  expect(count("/contents/")).toBe(reads + 1);
});

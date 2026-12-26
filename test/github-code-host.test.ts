import { describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { activeCodeHost, createGitHubCodeHost } from "../src/code-host";
import {
  createFakeCheckRuns,
  createFakeMergeQueue,
  fakeMergeReadiness,
  fakeRequiredChecks,
  fakeWorkflowReads,
  type FakeWorkflows,
  type GitHubClient,
  type GitHubResponse,
} from "../src/github";
import {
  createFakeCodeHost,
  fakeCodeHostContext,
  type ChangeRef,
  type CodeHostFixture,
  type HostConnection,
  type ReadyToMerge,
} from "../src/plugins";
import { codeHostContract, type HostScenario } from "./code-host-contract";

const NOW = Date.UTC(2026, 0, 2);
const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});
const BOT = { login: "paws[bot]", id: 99, type: "Bot" };
const README = "# Widgets\n";
const STATES: Record<string, { status: string; conclusion: string | null }> = {
  success: { status: "COMPLETED", conclusion: "SUCCESS" },
  failure: { status: "COMPLETED", conclusion: "FAILURE" },
  neutral: { status: "COMPLETED", conclusion: "NEUTRAL" },
  cancelled: { status: "COMPLETED", conclusion: "CANCELLED" },
  skipped: { status: "COMPLETED", conclusion: "SKIPPED" },
  queued: { status: "QUEUED", conclusion: null },
  running: { status: "IN_PROGRESS", conclusion: null },
};

type Request = Parameters<GitHubClient["request"]>[0];
type Pull = {
  number: number;
  title: string;
  body: string;
  state: "open" | "closed";
  merged_at: string | null;
  merge_commit_sha: string | null;
  head: { ref: string; sha: string };
  base: { ref: string; sha: string };
};
type Extra = {
  workflows?: FakeWorkflows;
  /* Why: Where a check comes from, for the rule that a pull request needs its own run. */
  workflowRun?: { event: string; url: string; file: { path: string } };
  threads?: ReturnType<
    typeof fakeMergeReadiness
  >["data"]["repository"]["pullRequest"]["reviewThreads"]["nodes"];
  answer?: (request: Request) => GitHubResponse | null;
};

const ok = (body: unknown, status = 200): GitHubResponse => ({ status, body });
const refuse = (status: number, message: string) => ok({ message }, status);

/* Why: GitHub in memory, with the answers of its real addresses. An address that it doesn't know fails the test. */
function createFakeGitHubRemote(scenario: HostScenario, extra: Extra) {
  let commits = 0;
  const commit = () => (++commits).toString(16).padStart(40, "0");
  const branches = new Map([
    ["main", commit()],
    ["paws/contract", commit()],
  ]);
  const pulls: Pull[] = [];
  const comments: { id: number; issue: number; body: string }[] = [];
  const requests: Request[] = [];
  const rules = { protection: [...(scenario.required ?? [])] };
  const queue = createFakeMergeQueue({ branches: scenario.refuses === "queue" ? ["main"] : [] });
  const runs = createFakeCheckRuns();

  const show = (pull: Pull) => ({
    ...pull,
    html_url: `https://github.com/acme/widgets/pull/${pull.number}`,
    user: BOT,
    created_at: "2026-01-01T00:00:00Z",
    head: {
      ...pull.head,
      sha: pull.state === "open" ? branches.get(pull.head.ref)! : pull.head.sha,
      repo: { full_name: "acme/widgets" },
    },
    base: { ...pull.base, repo: { full_name: "acme/widgets" } },
    mergeable: !scenario.conflict,
    mergeable_state: scenario.conflict
      ? "dirty"
      : scenario.refuses === "behind"
        ? "behind"
        : "clean",
  });
  const showComment = ({ id, issue, body }: (typeof comments)[number]) => ({
    id,
    body,
    user: BOT,
    html_url: `https://github.com/acme/widgets/pull/${issue}#issuecomment-${id}`,
    created_at: "2026-01-01T00:00:00Z",
  });
  const contexts = () => ({
    pageInfo: { hasNextPage: scenario.fault === "page", endCursor: null },
    nodes: (scenario.checks ?? []).map(
      (check) =>
        check && {
          ...(check.name === null ? {} : { name: check.name }),
          ...(STATES[check.state] ?? { status: "COMPLETED", conclusion: check.state }),
          detailsUrl: "https://github.com/acme/widgets/actions/runs/7/job/70",
          databaseId: 70,
          checkSuite: { app: { slug: "github-actions" }, workflowRun: extra.workflowRun ?? null },
        },
    ),
  });

  const graphql = ({ body }: Request): GitHubResponse => {
    const { query, variables } = body as { query: string; variables: Record<string, string> };
    if (query.includes("query PullReview"))
      return ok({ data: { repository: { pullRequest: { reviewDecision: null } } } });
    if (scenario.fault === "checks") return ok({ errors: [{ message: "Something went wrong" }] });
    if (query.includes("query CommitChecks"))
      return ok({
        data: {
          repository: {
            object: { oid: variables.commit, statusCheckRollup: { contexts: contexts() } },
          },
        },
      });
    if (!query.includes("query MergeReadiness")) throw new Error(`Unknown query: ${query}`);
    const answer = fakeMergeReadiness(variables.head!);
    const { object, pullRequest } = answer.data.repository;
    pullRequest.baseRef.target.oid = branches.get("main")!;
    pullRequest.reviewThreads.nodes = extra.threads ?? [];
    return ok({
      data: {
        repository: {
          pullRequest,
          object: { ...object, statusCheckRollup: { state: "SUCCESS", contexts: contexts() } },
        },
      },
    });
  };

  const merge = (pull: Pull): GitHubResponse => {
    if (scenario.conflict) return refuse(405, "Merge conflict between base and head");
    if (scenario.fault === "merge") return refuse(405, "Squash merges are not allowed here.");
    if (scenario.refuses === "not_allowed")
      return refuse(403, "Resource not accessible by integration");
    if (scenario.refuses === "queue")
      return refuse(405, "Changes must be made through the merge queue");
    if (scenario.refuses === "behind") return refuse(405, "The branch must be up to date.");
    const failing = scenario.checks?.find((check) => check && check.state !== "success");
    if (failing) return refuse(405, `Required status check "${failing.name}" is failing.`);
    pull.head.sha = branches.get(pull.head.ref)!;
    pull.merge_commit_sha = commit();
    branches.set(pull.base.ref, pull.merge_commit_sha);
    Object.assign(pull, { state: "closed", merged_at: "2026-01-02T00:00:00Z" });
    return ok({ merged: true, sha: pull.merge_commit_sha });
  };

  const repository = async (request: Request, path: string): Promise<GitHubResponse> => {
    const { method } = request;
    // Why: Only what JSON keeps reaches GitHub.
    const body = JSON.parse(JSON.stringify(request.body ?? {})) as Record<string, string>;
    const route = `${method} ${path.split("?")[0]}`;
    const number = Number(/\/(?:pulls|issues)\/(\d+)/.exec(path)?.[1]);
    const pull = pulls.find((each) => each.number === number);
    const ref = /^GET \/git\/ref\/heads\/(.+)$/.exec(route)?.[1];
    if (ref) {
      const sha = branches.get(decodeURIComponent(ref));
      return sha ? ok({ object: { type: "commit", sha } }) : refuse(404, "Not Found");
    }
    if (scenario.fault === "rules" && /^GET \/(rules|branches)\//.test(route))
      return refuse(403, "Resource not accessible by integration");
    if (/\/protection\//.test(route)) return refuse(403, "Resource not accessible by integration");
    const shared =
      fakeRequiredChecks(request, rules) ??
      runs.respond(request) ??
      fakeWorkflowReads(request, extra.workflows);
    if (shared) return shared;
    if (route === "GET ") return ok({ default_branch: "main" });
    if (route.startsWith("GET /git/trees/"))
      return ok({
        tree: [
          { type: "tree", mode: "040000", sha: "tree", path: "src" },
          { type: "commit", mode: "160000", sha: "submodule", path: "vendor" },
          { type: "blob", mode: "100644", sha: "readme", path: "README.md", size: README.length },
        ],
      });
    if (route === "GET /git/blobs/readme")
      return ok({ encoding: "base64", content: Buffer.from(README).toString("base64") });
    if (route.startsWith("GET /compare/")) {
      const [base] = path.slice("/compare/".length).split("...");
      const merged = scenario.refuses === "behind" ? "e".repeat(40) : base;
      return ok({ merge_base_commit: { sha: merged } });
    }
    if (route === "GET /pulls") {
      const branch = new URLSearchParams(path.split("?")[1]).get("head")!.split(":")[1];
      return ok(
        pulls
          .filter(({ head }) => head.ref === branch)
          .map(show)
          .reverse(),
      );
    }
    if (route === "POST /pulls") {
      const created: Pull = {
        number: pulls.length + 1,
        title: body.title!,
        body: body.body!,
        state: "open",
        merged_at: null,
        // Why: GitHub fills this in before the merge too, and it isn't the merge.
        merge_commit_sha: "c".repeat(40),
        head: { ref: body.head!, sha: branches.get(body.head!)! },
        base: { ref: body.base!, sha: "0".repeat(40) },
      };
      pulls.push(created);
      return ok(show(created), 201);
    }
    if (pull && route === `GET /pulls/${number}`) return ok(show(pull));
    if (pull && route === `PATCH /pulls/${number}`) {
      if (body.state === "closed") pull.head.sha = branches.get(pull.head.ref)!;
      return ok(show(Object.assign(pull, body)));
    }
    if (pull && route === `PUT /pulls/${number}/merge`) return merge(pull);
    if (route === `GET /pulls/${number}/reviews` || route === `GET /pulls/${number}/comments`)
      return ok([]);
    if (route === `GET /issues/${number}/comments`)
      return ok(comments.filter(({ issue }) => issue === number).map(showComment));
    if (route === `POST /issues/${number}/comments`) {
      comments.push({ id: comments.length + 1, issue: number, body: body.body! });
      return ok(showComment(comments.at(-1)!), 201);
    }
    const edited = /^PATCH \/issues\/comments\/(\d+)$/.exec(route)?.[1];
    const comment = comments.find(({ id }) => id === Number(edited));
    if (comment) return ok(showComment(Object.assign(comment, body)));
    throw new Error(`Unknown address: ${route}`);
  };

  const client: GitHubClient = {
    async request(request) {
      requests.push(request);
      const special = extra.answer?.(request);
      if (special) return special;
      const { path } = request;
      if (path === "/app/installations/5/access_tokens") {
        const { permissions, repositories } = request.body as Record<string, object>;
        return ok(
          {
            token: "installation-token",
            expires_at: new Date(NOW + 60 * 60_000).toISOString(),
            permissions,
            ...(repositories
              ? {
                  repository_selection: "selected",
                  repositories: [{ name: "widgets", full_name: "acme/widgets" }],
                }
              : {}),
          },
          201,
        );
      }
      if (path === "/app") return ok({ id: 7, slug: "paws" });
      if (path.startsWith("/users/")) return ok(BOT);
      if (path.startsWith("/installation/repositories"))
        return ok({
          repositories: [
            {
              owner: { login: "acme" },
              name: "widgets",
              clone_url: "https://github.com/acme/widgets.git",
              default_branch: "main",
              private: true,
            },
          ],
        });
      if (path === "/graphql") return (await queue.respond(request)) ?? graphql(request);
      return repository(request, path.slice("/repos/acme/widgets".length));
    },
  };
  return {
    client,
    branches,
    pulls,
    requests,
    push: (branch: string) => branches.set(branch, commit()),
  };
}

function gitHubFixture(scenario: HostScenario = {}, extra: Extra = {}) {
  const remote = createFakeGitHubRemote(scenario, extra);
  const connection: HostConnection = {
    id: "github-connection",
    workspaceId: "workspace",
    account: "acme",
    repositories: ["acme/widgets"],
    generation: 1,
    details: { installationId: "5" },
  };
  return {
    remote,
    plugin: createGitHubCodeHost({ client: remote.client, sleep: async () => {} }),
    context: fakeCodeHostContext([connection], {
      settings: { appId: "7" },
      secrets: { "private-key": privateKey },
    }),
    connection,
    repository: "acme/widgets",
    async pushSomethingElse({ number }: ChangeRef) {
      remote.push(remote.pulls[number - 1]!.head.ref);
    },
  } satisfies CodeHostFixture & { remote: typeof remote };
}

async function opened(scenario: HostScenario = {}, extra: Extra = {}, member?: string) {
  const { plugin, context, connection, remote } = gitHubFixture(scenario, extra);
  const host = plugin.host(context, connection);
  const input = {
    repository: "acme/widgets",
    branch: "paws/contract",
    expectedHead: remote.branches.get("paws/contract")!,
    base: "main",
    title: "Change",
    body: "",
    ...(member ? { member: { login: member, token: "member-token" } } : {}),
  };
  const result = await host.changes.open(input);
  if (result.outcome !== "opened") throw new Error(result.outcome);
  const { change } = result;
  const merge = () =>
    host.merge({
      ready: {
        way: "merge",
        change: change.ref,
        head: change.head.commit,
        base: change.base.commit,
      } as ReadyToMerge<"merge">,
      title: "Change (#1)",
      message: "Why",
    });
  const state = async () => {
    const read = await host.state(change.ref, change.head.commit);
    if (read.outcome !== "ready") throw new Error(read.outcome);
    return read.state;
  };
  return { host, remote, result, change, merge, state };
}

codeHostContract("github", (scenario) => gitHubFixture(scenario));

describe("GitHub as a code host", () => {
  test("Paws can't use it beside another code host", () => {
    const github = createGitHubCodeHost();
    expect(activeCodeHost([github])).toBe(github);
    expect(() => activeCodeHost([github, createFakeCodeHost().plugin])).toThrow(
      "Paws can use one code host",
    );
  });

  test("neutral is skipped, and a cancelled check can start again", async () => {
    const checks = ["neutral", "cancelled", "running"].map((state) => ({ name: state, state }));
    const read = (await (await opened({ checks })).state()).checks;
    expect(read.known && read.value).toMatchObject([
      { name: "neutral", state: "skipped", run: { runId: "7", jobId: "70" } },
      { name: "cancelled", state: "failed", cancelled: true },
      { name: "running", state: "running", app: "github-actions", thirdParty: false },
    ]);
  });

  test("a push run that passed doesn't stand in for the pull request's own run", async () => {
    const path = ".github/workflows/ci.yml";
    const { state } = await opened(
      { checks: [{ name: "test", state: "success" }], required: ["test"] },
      {
        workflowRun: {
          event: "push",
          url: "https://github.com/acme/widgets/actions/runs/7",
          file: { path },
        },
        workflows: {
          files: { [path]: "on: [push, pull_request]" },
          runs: [{ path, id: 7, event: "push", status: "completed", conclusion: "success" }],
        },
      },
    );
    const { checks, missingRuns } = await state();
    expect(checks).toMatchObject({ known: true, value: [{ name: "test", state: "running" }] });
    expect(missingRuns).toEqual({ known: true, value: [path] });
  });

  test("open threads name who wrote them, and a cut one is unknown", async () => {
    const comment = (login: string, type: string) => ({
      author: { login, type },
      body: "Look",
      url: `https://github.com/${login}`,
    });
    const threads = [
      { id: "T1", isResolved: true, comments: { totalCount: 0, nodes: [] } },
      { id: "T2", isResolved: false, comments: { totalCount: 1, nodes: [comment("paws", "Bot")] } },
      { id: "T3", isResolved: false, comments: { totalCount: 9, nodes: [comment("ada", "User")] } },
    ];
    const { openThreads } = await (await opened({}, { threads })).state();
    expect(openThreads).toEqual({
      known: true,
      value: [
        {
          id: "T2",
          url: "https://github.com/paws",
          comments: {
            known: true,
            value: [{ author: { login: "paws[bot]", bot: true }, body: "Look" }],
          },
        },
        {
          id: "T3",
          url: "https://github.com/ada",
          comments: { known: false, reason: expect.any(String) },
        },
      ],
    });
  });

  test("it opens as the app when GitHub refuses the member", async () => {
    const { result, remote } = await opened(
      {},
      {
        answer: ({ method, path, token }) =>
          method === "POST" && path.endsWith("/pulls") && token === "member-token"
            ? refuse(403, "Forbidden")
            : null,
      },
      "ada",
    );
    expect(result).toMatchObject({ memberRefused: expect.stringContaining("@ada") });
    const tokens = remote.requests.filter(
      ({ method, path }) => method === "POST" && path.endsWith("/pulls"),
    );
    expect(tokens.map(({ token }) => token)).toEqual(["member-token", "installation-token"]);
  });

  test("a fork's branch with the same name isn't this branch", async () => {
    const { plugin, context, connection, remote } = gitHubFixture(
      {},
      {
        answer: ({ method, path }) =>
          method === "GET" && path.includes("/pulls?")
            ? ok([
                {
                  number: 9,
                  html_url: "https://github.com/acme/widgets/pull/9",
                  title: "Fork",
                  state: "open",
                  user: BOT,
                  head: { ref: "paws/contract", sha: "f", repo: { full_name: "acme/fork" } },
                  base: { ref: "main", sha: "b", repo: { full_name: "acme/widgets" } },
                  created_at: "2026-01-01T00:00:00Z",
                },
              ])
            : null,
      },
    );
    const { changes } = plugin.host(context, connection);
    expect(await changes.find("acme/widgets", "paws/contract")).toEqual({
      state: "ready",
      value: [],
    });
    expect(remote.requests.some(({ path }) => path.includes("head=acme%3Apaws%2Fcontract"))).toBe(
      true,
    );
  });

  test("it squashes at the exact head with Paws' own text", async () => {
    const { merge, remote, change } = await opened();
    expect(await merge()).toMatchObject({ outcome: "merged" });
    expect(remote.requests.find(({ method }) => method === "PUT")?.body).toEqual({
      merge_method: "squash",
      sha: change.head.commit,
      commit_title: "Change (#1)",
      commit_message: "Why",
    });
  });

  test.each<[string, GitHubResponse, object]>([
    ["a server error", refuse(502, "Bad Gateway"), { outcome: "unknown" }],
    ["an unreadable answer", ok({ merged: false }), { outcome: "unknown" }],
    ["a moved head", refuse(409, "Head branch was modified"), { outcome: "unknown" }],
    ["a moved base", refuse(405, "Base branch was modified."), { outcome: "base_moved" }],
    ["another refusal", refuse(422, "Validation Failed"), { outcome: "refused", why: "other" }],
  ])("%s during the merge", async (_name, response, expected) => {
    const { merge } = await opened(
      {},
      { answer: ({ method }) => (method === "PUT" ? response : null) },
    );
    expect(await merge()).toMatchObject(expected);
  });

  test("a call without the app's key is refused, not empty", async () => {
    const { plugin, connection } = gitHubFixture();
    const host = plugin.host(fakeCodeHostContext([connection]), connection);
    expect(await host.repositories()).toMatchObject({ state: "refused" });
    expect(await host.checks("acme/widgets", "a".repeat(40))).toMatchObject({ known: false });
    expect(await host.gitAccess("acme/widgets", "read")).toMatchObject({ state: "refused" });
  });
});

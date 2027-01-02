import { type GitHubResponse, GitHubHttpError } from "../packages/plugin-github/src/host-fault";
import { describe, expect, test } from "bun:test";
import { createHmac, generateKeyPairSync } from "node:crypto";
import { boundGitHubHost, createGitHubCodeHost } from "../packages/plugin-github/src/host";
import { createDatabaseTurn } from "../src/auth";
import { readSettingsByPrefixSteps } from "../src/db";
import { createFakeRepositoryAccess } from "../src/git";
import { host as services, useHost } from "../packages/plugin-github/src/runtime";
import { packagedPlugin } from "./packaged-plugin";
import { tempStore } from "./pglite";
import {
  activeCodeHost,
  codeHostEngineOf,
  codeHostRuntime,
  createCodeHostTurns,
  CODE_HOST_PARTS,
  hostPart,
  type CodeHostPart,
} from "../src/code-host";
import {
  createFakeCheckRuns,
  createFakeMergeQueue,
  createFakePullRequestArtifactAttachments,
  createFakeReviewReplies,
  createFakeReviewThreads,
  fakeMergeReadiness,
  fakePull,
  fakeRequiredChecks,
  fakeWorkflowReads,
  type FakeWorkflows,
  type GitHubClient,
} from "../packages/plugin-github/src/github";
import { publishChange, type PublishChangeInput } from "../src/loop/publish-change";
import {
  createFakeCodeHost,
  runCodeHostContract,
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
  workflowRun?: (check: number) => { event: string; url: string; file: { path: string } };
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
  const queue = createFakeMergeQueue({
    branches: scenario.refuses === "queue" ? ["main"] : [],
    headOf: () => branches.get("paws/contract")!,
  });
  const runs = createFakeCheckRuns();
  runs.commits = () => [...branches.values()];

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
      (check, index) =>
        check && {
          ...(check.name === null ? {} : { name: check.name }),
          ...(STATES[check.state] ?? { status: "COMPLETED", conclusion: check.state }),
          detailsUrl: "https://github.com/acme/widgets/actions/runs/7/job/70",
          databaseId: 70,
          checkSuite: {
            app: { slug: "github-actions" },
            workflowRun: extra.workflowRun?.(index) ?? null,
          },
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
    if (failing) {
      const state = failing.state === "queued" ? "queued" : "failing";
      return refuse(405, `Required status check "${failing.name}" is ${state}.`);
    }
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
    queue,
    runs,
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
  const commit = "b".repeat(40);
  const secret = "contract-secret";
  const body = Buffer.from(
    JSON.stringify({
      installation: { id: 5 },
      repository: { full_name: "acme/widgets" },
      action: "completed",
      check_suite: { id: 9, head_sha: commit },
    }),
  );
  return {
    remote,
    completedSuite: {
      deliveryId: "contract-suite",
      commit,
      request: {
        receivedAtMs: 1,
        body,
        headers: {
          "x-github-event": "check_suite",
          "x-github-delivery": "contract-suite",
          "x-hub-signature-256":
            "sha256=" + createHmac("sha256", secret).update(body).digest("hex"),
        },
      },
    },
    plugin: createGitHubCodeHost({ client: remote.client, sleep: async () => {} }),
    context: fakeCodeHostContext([connection], {
      settings: { appId: "7" },
      secrets: { "private-key": privateKey, "webhook-secret": secret },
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

  test("a state read asks GitHub again only for what can change", async () => {
    const checks = [{ name: "test", state: "running" as const }];
    const { host, change, state, remote } = await opened({ checks, required: ["test"] });
    const paths = async (read: () => Promise<unknown>) => {
      const from = remote.requests.length;
      await read();
      const asked = remote.requests.slice(from).map(({ method, path }) => `${method} ${path}`);
      return asked.filter((request) => !request.endsWith("/access_tokens"));
    };
    const first = await paths(state);
    expect(first.filter((path) => path.includes("/rules/branches/main"))).toHaveLength(1);
    const again = await paths(state);
    expect(again.sort()).toEqual([
      "GET /repos/acme/widgets/pulls/1",
      "POST /graphql",
      "POST /graphql",
      "POST /graphql",
    ]);
    const review = await paths(async () =>
      expect(await host.review?.(change.ref)).toEqual({ known: true, value: "none" }),
    );
    expect(review).toEqual(["POST /graphql"]);
  });

  test("a push run that passed doesn't stand in for the pull request's own run", async () => {
    const path = ".github/workflows/ci.yml";
    const { state } = await opened(
      { checks: [{ name: "test", state: "success" }], required: ["test"] },
      {
        workflowRun: () => ({
          event: "push",
          url: "https://github.com/acme/widgets/actions/runs/7",
          file: { path },
        }),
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

  test("a workflow that didn't start isn't missed when another one reported its check", async () => {
    const paths = [".github/workflows/ci.yml", ".github/workflows/ci-skip.yml"];
    const check = { name: "test", state: "success" };
    const { state } = await opened(
      { checks: [check, check], required: ["test"] },
      {
        workflowRun: (index) => ({
          event: index === 0 ? "push" : "pull_request",
          url: `https://github.com/acme/widgets/actions/runs/${7 + index}`,
          file: { path: paths[index]! },
        }),
        workflows: {
          files: Object.fromEntries(paths.map((path) => [path, "on: [push, pull_request]"])),
          runs: paths.map((path, index) => ({
            path,
            id: 7 + index,
            event: index === 0 ? "push" : "pull_request",
            status: "completed",
            conclusion: "success",
          })),
        },
      },
    );
    const { checks, missingRuns } = await state();
    expect(checks).toMatchObject({ known: true, value: [{ name: "test", state: "passed" }] });
    expect(missingRuns).toEqual({ known: true, value: [] });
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
    expect(result).toMatchObject({ memberRefused: "GitHub refused ada's token (403)." });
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

  test("a merged pull request at this commit counts before a closed one", async () => {
    const { plugin, context, connection, remote } = gitHubFixture();
    const sha = remote.branches.get("paws/contract")!;
    const used = (number: number, more: object) => ({
      ...fakePull({ number, branch: "paws/contract", sha, repository: "acme/widgets", ...more }),
      merge_commit_sha: "d".repeat(40),
    });
    remote.pulls.push(
      used(1, { state: "closed", base: "release" }),
      used(2, { merged: "d".repeat(40) }),
      used(3, { state: "closed" }),
    );
    const { changes } = plugin.host(context, connection);
    const input = { repository: "acme/widgets", branch: "paws/contract", title: "", body: "" };
    const open = () => changes.open({ ...input, expectedHead: sha, base: "main" });
    const change = (number: number) => ({ repository: "acme/widgets", number });
    expect(await open()).toEqual({ outcome: "taken", why: "merged", change: change(2) });
    remote.pulls.splice(1, 1);
    expect(await open()).toEqual({ outcome: "taken", why: "closed", change: change(3) });
    remote.pulls.splice(1, 1);
    expect(await open()).toMatchObject({ outcome: "opened" });
  });

  test("a new pull request survives when its base can't be read", async () => {
    let created = false;
    const { result } = await opened(
      {},
      {
        answer({ method, path }) {
          if (method === "POST" && path.endsWith("/pulls")) created = true;
          return created && path.endsWith("/git/ref/heads/main")
            ? refuse(502, "Bad Gateway")
            : null;
        },
      },
    );
    expect(result).toMatchObject({ outcome: "opened", change: { ref: { number: 1 } } });
  });

  test("only a draft-specific GitHub refusal retries as a regular PR", async () => {
    for (const unsupported of [false, true]) {
      const attempts: boolean[] = [];
      const { plugin, context, connection, remote } = gitHubFixture(
        {},
        {
          answer(req) {
            if (req.method !== "POST" || !req.path.endsWith("/pulls")) return null;
            const draft = (req.body as { draft?: boolean }).draft === true;
            attempts.push(draft);
            return draft
              ? refuse(
                  422,
                  unsupported
                    ? "Draft pull requests are not supported in this repository."
                    : "Validation Failed",
                )
              : null;
          },
        },
      );
      const result = await plugin.host(context, connection).changes.open({
        repository: "acme/widgets",
        branch: "paws/contract",
        base: "main",
        expectedHead: remote.branches.get("paws/contract")!,
        title: "Test",
        body: "",
        draft: true,
      });
      expect(attempts).toEqual(unsupported ? [true, false] : [true]);
      expect(result).toMatchObject(
        unsupported ? { outcome: "opened", change: { draft: false } } : { outcome: "refused" },
      );
    }
  });

  test("publishing opens, updates and comments with GitHub's own requests", async () => {
    const { plugin, context, connection, remote } = gitHubFixture();
    const { changes, requestReviewers } = plugin.host(context, connection);
    const head = remote.branches.get("paws/contract")!;
    const publish = (more: Partial<PublishChangeInput>) =>
      publishChange({
        host: { changes, requestReviewers },
        repository: "acme/widgets",
        itemId: "item",
        issue: "ENG-7",
        title: "Add widgets",
        evidence: "Closeout: accepted",
        head,
        expected: head,
        changed: null,
        begin: async () => new AbortController().signal,
        push: async () => ({ branch: "paws/contract", head }),
        ...more,
      });
    const writes = () =>
      remote.requests
        .splice(0)
        .filter(({ method, path }) => method !== "GET" && !path.endsWith("/access_tokens"))
        .map(({ method, path, body }) => ({ route: `${method} ${path}`, body }));
    const pulls = "/repos/acme/widgets/pulls";
    const body = "Fixes ENG-7\n\nCloseout: accepted\n";
    await publish({ reviewer: "ada" });
    expect(writes()).toEqual([
      {
        route: `POST ${pulls}`,
        body: { title: "Add widgets", head: "paws/contract", base: "main", draft: true, body },
      },
      { route: `POST ${pulls}/1/requested_reviewers`, body: { reviewers: ["ada"] } },
    ]);
    await publish({ recordedPull: 1 });
    expect(writes()).toEqual([]);
    await publish({ recordedPull: 1, title: "Add more widgets" });
    expect(writes()).toEqual([
      { route: `PATCH ${pulls}/1`, body: { title: "Add more widgets", body } },
    ]);
    await publish({ linkedPull: 1 });
    await publish({ linkedPull: 1 });
    expect(writes()).toEqual([
      {
        route: "POST /repos/acme/widgets/issues/1/comments",
        body: { body: `${body.trim()}\n\n<!-- paws:published:${head} -->` },
      },
    ]);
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

  test("only a rate limit says when to send the merge again", async () => {
    for (const [status, retryAt] of [
      [403, NOW + 60_000],
      [503, undefined],
    ] as const) {
      const { merge } = await opened(
        {},
        {
          answer: ({ method }) => {
            if (method !== "PUT") return null;
            throw new GitHubHttpError({ status, body: {}, retryAfterMs: 60_000 });
          },
        },
      );
      const sent = await merge();
      expect(sent).toMatchObject({ outcome: "unknown" });
      expect("retryAt" in sent ? sent.retryAt : undefined).toBe(retryAt);
    }
  });

  test("a base branch that GitHub doesn't show stops the merge before the call", async () => {
    let hidden = false;
    const { merge, remote } = await opened(
      {},
      {
        answer: ({ path }) =>
          hidden && path.includes("/git/ref/heads/main") ? refuse(404, "Not Found") : null,
      },
    );
    hidden = true;
    expect(await merge()).toMatchObject({ outcome: "unknown" });
    expect(remote.requests.some(({ method }) => method === "PUT")).toBe(false);
  });

  test("a call without the app's key is refused, not empty", async () => {
    const { plugin, connection } = gitHubFixture();
    const host = plugin.host(fakeCodeHostContext([connection]), connection);
    expect(await host.repositories()).toMatchObject({ state: "refused" });
    expect(await host.checks("acme/widgets", "a".repeat(40))).toMatchObject({ known: false });
    expect(await host.gitAccess("acme/widgets", "read")).toMatchObject({ state: "refused" });
  });
});

const HEAD = "a".repeat(40);
const run = (id: number, over: object = {}) => ({
  id,
  run_attempt: 1,
  path: ".github/workflows/ci.yml",
  event: "pull_request",
  head_branch: "paws/contract",
  head_sha: HEAD,
  status: "completed",
  conclusion: "success",
  run_started_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:01:00Z",
  html_url: `https://github.com/acme/widgets/actions/runs/${id}`,
  head_repository: { full_name: "acme/widgets" },
  ...over,
});
const actions =
  (runs: ReturnType<typeof run>[], total = runs.length, post = ok({}, 201)) =>
  ({ method, path }: Request) => {
    if (method === "POST" && path.includes("/actions/runs/")) return post;
    return path.includes("/actions/runs?") ? ok({ total_count: total, workflow_runs: runs }) : null;
  };

const REPORT = {
  key: "work-1",
  title: "3 checks passed",
  text: "| Check | Result |",
  url: "https://paws.example/work/1",
  startedAt: NOW,
};
const RUNNING = { ...REPORT, state: "running", completedAt: null } as const;
const finished = (state: "passed" | "failed" | "not_needed") => ({
  ...REPORT,
  state,
  completedAt: NOW + 1_000,
});
type Report = typeof RUNNING | ReturnType<typeof finished>;

function reporting(extra: Extra = {}) {
  const fixture = gitHubFixture({}, extra);
  const commit = fixture.remote.branches.get("paws/contract")!;
  /* Why: A new host each time, as after a restart. */
  const report = (
    next: Report,
    over: { commit?: string; text?: string; url?: string | null } = {},
  ) =>
    fixture.plugin.host(fixture.context, fixture.connection).checkReport!("acme/widgets", {
      commit,
      ...next,
      ...over,
    });
  const { remote } = fixture;
  return { remote, commit, report, rows: () => remote.runs.runs[commit] ?? [] };
}

describe("GitHub's check report", () => {
  test.each([
    [RUNNING, "in_progress", undefined],
    [finished("passed"), "completed", "success"],
    [finished("failed"), "completed", "failure"],
    [finished("not_needed"), "completed", "skipped"],
  ] as const)("a report is one check run: %#", async (next, status, conclusion) => {
    const { report, rows } = reporting();
    const first = await report(next);
    expect(first).toEqual({
      state: "ready",
      value: { url: "https://github.com/acme/widgets/runs/1" },
    });
    const [created] = structuredClone(rows());
    expect(created).toMatchObject({
      name: "Paws",
      external_id: "work-1",
      status,
      details_url: REPORT.url,
      started_at: "2026-01-02T00:00:00.000Z",
      output: { title: REPORT.title, summary: REPORT.text },
    });
    expect(created!.conclusion).toBe(conclusion);
    expect(created!.completed_at).toBe(conclusion && "2026-01-02T00:00:01.000Z");
    expect(await report(next)).toEqual(first);
    expect(rows()).toEqual([created!]);
  });

  test("a new process updates the run that an earlier one made", async () => {
    const { report, rows } = reporting();
    await report(RUNNING);
    await report(finished("failed"));
    await report(finished("passed"));
    expect(rows()).toMatchObject([{ id: 1, status: "completed", conclusion: "success" }]);
  });

  test("two reports at once make one run", async () => {
    const { report, rows } = reporting();
    await Promise.all([report(RUNNING), report(RUNNING), report(finished("passed"))]);
    expect(rows()).toMatchObject([{ status: "completed" }]);
  });

  test("a slow sign-in doesn't let a newer report go first", async () => {
    const { remote, commit, rows } = reporting();
    const slow = Promise.withResolvers<void>();
    let signIns = 0;
    const token = { token: "provider-token", expiresAt: NOW, appId: "7" };
    const host = boundGitHubHost(
      {
        appId: "",
        installationId: "",
        privateKeyPem: "",
        client: remote.client,
        tokenProvider: {
          mode: "app",
          tokenFor: async () => token.token,
          signIn: async () => {
            if (++signIns === 1) await slow.promise;
            return token;
          },
        },
      },
      createFakeRepositoryAccess({}),
    );
    const running = host.checkReport!("acme/widgets", { ...RUNNING, commit });
    const passed = host.checkReport!("acme/widgets", { ...finished("passed"), commit });
    slow.resolve();
    await Promise.all([running, passed]);
    expect(rows()).toMatchObject([{ id: 1, conclusion: "success" }]);
  });

  test.each([
    ["no answer", 1],
    ["a refusal", 0],
  ])("after %s to a new run, the turn is kept: %i", async (kind, kept) => {
    const previous = services();
    const { db, close } = await tempStore();
    useHost({ ...codeHostRuntime, inTurn: createCodeHostTurns(createDatabaseTurn(db)) });
    try {
      const { report } = reporting({
        answer: ({ method, path }) => {
          if (method !== "POST" || !path.endsWith("/check-runs")) return null;
          if (kind === "no answer") throw new DOMException("timed out", "TimeoutError");
          throw new GitHubHttpError(refuse(429, "Too many requests"));
        },
      });
      expect(await report(RUNNING)).toMatchObject({ state: "unavailable" });
      const turns = await db.run((q) => readSettingsByPrefixSteps(q, "code-host-turn:"));
      expect(turns.size).toBe(kept);
    } finally {
      useHost(previous);
      await close();
    }
  });

  test("two Paws processes with one database make one run", async () => {
    const previous = services();
    const { db, close } = await tempStore();
    const processes = [
      createCodeHostTurns(createDatabaseTurn(db)),
      createCodeHostTurns(createDatabaseTurn(db)),
    ];
    let calls = 0;
    useHost({
      ...codeHostRuntime,
      inTurn: (...args) => processes[calls++ % 2]!(...args),
    });
    try {
      const { report, rows } = reporting();
      await Promise.all([report(RUNNING), report(RUNNING)]);
      expect(calls).toBe(2);
      expect(rows()).toMatchObject([{ id: 1, status: "in_progress" }]);
    } finally {
      useHost(previous);
      await close();
    }
  });

  test("running after a finished report is a new run, and later reports update that one", async () => {
    const { report, rows } = reporting();
    await report(finished("failed"));
    await report(RUNNING);
    await report(RUNNING);
    expect(rows()).toMatchObject([
      { id: 1, conclusion: "failure" },
      { id: 2, name: "Paws", external_id: "work-1", status: "in_progress" },
    ]);
    await report(finished("passed"));
    expect(rows()).toMatchObject([
      { id: 1, conclusion: "failure" },
      { id: 2, conclusion: "success" },
    ]);
  });

  test("it finds its run behind a full page and leaves other apps and keys alone", async () => {
    const { remote, commit, report, rows } = reporting();
    const row = { name: "Paws", app: "paws", appId: 7, status: "in_progress" } as const;
    remote.runs.runs[commit] = [
      { ...row, id: 900, app: "other", appId: 8, external_id: "work-1" },
      ...Array.from({ length: 100 }, (_, id) => ({ ...row, id: 300 + id, external_id: "work-2" })),
      { ...row, id: 200, external_id: "work-1" },
    ];
    expect(await report(finished("passed"))).toMatchObject({ state: "ready" });
    expect(rows()).toHaveLength(102);
    expect(rows().filter(({ status }) => status === "completed")).toMatchObject([{ id: 200 }]);
  });

  test("it signs in as the app on a pull request that a member opened", async () => {
    const { host, remote, change } = await opened({}, {}, "ada");
    expect(remote.requests.some(({ token }) => token === "member-token")).toBe(true);
    const before = remote.requests.length;
    await host.checkReport!("acme/widgets", { ...RUNNING, commit: change.head.commit });
    const sent = remote.requests
      .slice(before)
      .filter(({ path }) => path.startsWith("/repos/"))
      .map(({ method, token }) => `${method} ${token}`);
    expect(sent).toEqual(["GET installation-token", "POST installation-token"]);
  });

  test("a host that signs in through a provider asks it for the app", async () => {
    const { remote, commit, rows } = reporting();
    const host = boundGitHubHost(
      {
        appId: "",
        installationId: "",
        privateKeyPem: "",
        client: remote.client,
        tokenProvider: {
          mode: "app",
          // Why: A token that comes without its app could belong to another one.
          tokenFor: async () => {
            throw new Error("The token has to come with its app.");
          },
          signIn: async () => ({ token: "provider-token", expiresAt: NOW, appId: "7" }),
        },
      },
      createFakeRepositoryAccess({}),
    );
    await host.checkReport!("acme/widgets", { ...RUNNING, commit });
    await host.checkReport!("acme/widgets", { ...finished("passed"), commit });
    expect(rows()).toMatchObject([{ id: 1, conclusion: "success" }]);
  });

  test("only an https address becomes the link, and an update takes an old one away", async () => {
    const { commit, report, rows } = reporting();
    const checks = `https://github.com/acme/widgets/commit/${commit}/checks`;
    const local = "http://127.0.0.1:8787/work/1";
    await report(RUNNING, { url: local });
    expect(rows()).toMatchObject([{ details_url: checks }]);
    await report(RUNNING);
    expect(rows()).toMatchObject([{ details_url: REPORT.url }]);
    for (const url of [local, null]) {
      await report(RUNNING);
      await report(RUNNING, { url });
      expect(rows()).toMatchObject([{ details_url: checks }]);
    }
  });

  test("a text over GitHub's limit is refused before anything is sent", async () => {
    const { remote, report, rows } = reporting();
    expect(await report(RUNNING, { text: "a".repeat(65_536) })).toEqual({
      state: "refused",
      message: "The report has 65536 characters, and GitHub takes at most 65535.",
    });
    expect(remote.requests).toEqual([]);
    expect(await report(RUNNING, { text: "a".repeat(65_535) })).toMatchObject({ state: "ready" });
    expect(rows()).toHaveLength(1);
  });

  test.each<[string, NonNullable<Extra["answer"]>]>([
    [
      "the token",
      ({ path }) =>
        path.endsWith("/access_tokens")
          ? refuse(422, "The permissions requested are not granted to this installation.")
          : null,
    ],
    [
      "the check run",
      ({ method, path }) =>
        method === "POST" && path.endsWith("/check-runs")
          ? refuse(403, "Resource not accessible by integration")
          : null,
    ],
  ])("a missing permission for %s is named", async (_name, answer) => {
    expect(await reporting({ answer }).report(RUNNING)).toEqual({
      state: "refused",
      message: expect.stringContaining("may not write checks on acme/widgets"),
    });
  });

  test("a missing commit is named", async () => {
    expect(await reporting().report(RUNNING, { commit: HEAD })).toEqual({
      state: "refused",
      message: `acme/widgets has no commit ${HEAD}.`,
    });
  });

  test.each([
    [200, `acme/widgets has no commit ${HEAD}.`],
    [404, "The GitHub App can't see acme/widgets. Install it there."],
  ])("a 404 is told apart by the repository's own answer: %i", async (status, message) => {
    const { report } = reporting({
      answer: ({ path }) => {
        if (path.includes("/check-runs?")) return refuse(404, "Not Found");
        return path === "/repos/acme/widgets" ? refuse(status, "Not Found") : null;
      },
    });
    expect(await report(RUNNING, { commit: HEAD })).toEqual({ state: "refused", message });
  });

  test("it asks only for the permission to write checks", async () => {
    const { remote, report } = reporting();
    await report(RUNNING);
    const asked = remote.requests.filter(({ path }) => path.endsWith("/access_tokens"));
    expect(asked).toMatchObject([{ body: { permissions: { checks: "write", metadata: "read" } } }]);
    expect(Object.keys((asked[0]!.body as { permissions: object }).permissions)).toHaveLength(2);
  });

  test("ten full pages that hold every run are enough", async () => {
    const { remote, commit, report, rows } = reporting();
    const row = { name: "Paws", app: "paws", appId: 7, status: "in_progress" } as const;
    remote.runs.runs[commit] = Array.from({ length: 1000 }, (_, id) => ({
      ...row,
      id: id + 1,
      external_id: "work-1",
    }));
    expect(await report(finished("passed"))).toMatchObject({ state: "ready" });
    expect(rows().filter(({ status }) => status === "completed")).toMatchObject([{ id: 1000 }]);
  });

  test("a rate limit says when to try again", async () => {
    const retryAt = NOW + 60_000;
    const { report } = reporting({
      answer: ({ method, path }) =>
        method === "POST" && path.endsWith("/check-runs")
          ? { ...refuse(403, "API rate limit exceeded"), rateLimitResetAt: retryAt }
          : null,
    });
    expect(await report(RUNNING)).toMatchObject({ state: "unavailable", retryAt });
  });

  test("a secondary rate limit without a time waits a minute", async () => {
    const { report } = reporting({
      answer: ({ method, path }) =>
        method === "POST" && path.endsWith("/check-runs")
          ? refuse(403, "You have exceeded a secondary rate limit.")
          : null,
    });
    expect(await report(RUNNING)).toMatchObject({ state: "unavailable", retryAt: NOW + 60_000 });
  });
});

describe("GitHub's optional parts", () => {
  test("GitHub has every part", () => {
    const { plugin, context, connection } = gitHubFixture();
    const host = plugin.host(context, connection);
    const parts = Object.keys(CODE_HOST_PARTS) as CodeHostPart[];
    expect(parts.filter((part) => "state" in hostPart(host, part))).toEqual([]);
  });

  test("a change enters the merge queue at its exact head and leaves it", async () => {
    const { host, change, remote } = await opened();
    const enter = (head: string) =>
      host.mergeQueue!.enter({
        way: "queue",
        change: change.ref,
        head,
        base: change.base.commit,
      } as ReadyToMerge<"queue">);
    expect(await host.mergeQueue!.read(change.ref)).toEqual({
      known: true,
      value: { state: "not_queued" },
    });
    expect(await enter(HEAD)).toMatchObject({ known: false });
    expect(remote.queue.enqueued).toEqual([]);
    expect(await enter(change.head.commit)).toMatchObject({ value: { state: "queued" } });
    expect(await host.mergeQueue!.leave(change.ref)).toMatchObject({ known: true });
    expect(remote.queue.isQueued(1)).toBe(false);
    remote.queue.remove(1, "failed_checks");
    expect(await host.mergeQueue!.read(change.ref)).toMatchObject({
      value: { state: "removed", cause: "failed" },
    });
    remote.queue.merge(1, HEAD);
    expect(await host.mergeQueue!.read(change.ref)).toEqual({
      known: true,
      value: { state: "merged", commit: HEAD },
    });
  });

  test.each<[string, GitHubResponse, object]>([
    ["a conflict", ok({ errors: [{ message: "merge conflict" }] }), { outcome: "conflict" }],
    [
      "a refusal",
      ok({ errors: [{ message: "No permission" }] }),
      { outcome: "refused", movedTo: null },
    ],
    ["a server error", refuse(502, "Bad Gateway"), { outcome: "unknown" }],
    [
      "a server error inside an answer",
      ok({ errors: [{ message: "Something went wrong while executing your query" }] }),
      { outcome: "unknown" },
    ],
  ])("%s while GitHub updates the branch", async (_name, response, expected) => {
    const { host, change } = await opened(
      {},
      {
        answer: ({ body }) => {
          const { query, variables } = (body ?? {}) as { query?: string; variables: object };
          if (query?.includes("mutation UpdatePullRequestBranch")) {
            expect(variables).toMatchObject({ expectedHead: "2".padStart(40, "0") });
            return response;
          }
          return query?.includes("query PullRequestBranch")
            ? ok({
                data: {
                  repository: { pullRequest: { id: "PR", headRefOid: "2".padStart(40, "0") } },
                },
              })
            : null;
        },
      },
    );
    const input = { change: change.ref, base: change.base.commit };
    const update = (expectedHead: string) => host.updateBranch!({ ...input, expectedHead });
    expect(await update(HEAD)).toEqual({ outcome: "head_moved", head: change.head.commit });
    expect(await update(change.head.commit)).toMatchObject(expected);
  });

  test("an updated branch counts only with the same patch", async () => {
    for (const same of [true, false]) {
      let head = "2".padStart(40, "0");
      const { host, change, remote } = await opened(
        {},
        {
          answer: ({ method, path, body, accept }) => {
            const { query } = (body ?? {}) as { query?: string };
            if (method === "GET" && accept === "diff")
              return ok(
                `diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-1\n+${same || path.includes(HEAD) ? 2 : 3}\n`,
              );
            if (query?.includes("query PullRequestBranch"))
              return ok({ data: { repository: { pullRequest: { id: "PR", headRefOid: head } } } });
            if (!query?.includes("mutation UpdatePullRequestBranch")) return null;
            head = HEAD;
            remote.branches.set("paws/contract", HEAD);
            return ok({ data: { updatePullRequestBranch: { pullRequest: { headRefOid: HEAD } } } });
          },
        },
      );
      const result = await host.updateBranch!({
        change: change.ref,
        expectedHead: change.head.commit,
        base: change.base.commit,
      });
      expect(result).toEqual(
        same
          ? { outcome: "updated", head: HEAD }
          : { outcome: "refused", message: expect.stringContaining("patch"), movedTo: HEAD },
      );
    }
  });

  test("it lists, answers and resolves review threads", async () => {
    const replies = createFakeReviewReplies();
    const threads = createFakeReviewThreads([
      { path: "a.ts", line: 3, comments: [{ author: "ada", body: "Why?", databaseId: 11 }] },
      { path: "b.ts", resolved: true, comments: [{ author: "ada", body: "Ok", databaseId: 12 }] },
    ] as never);
    const inline = (id: number, body: string) => ({
      id,
      body,
      user: { login: "ada", type: "User" },
      html_url: `https://github.com/acme/widgets/pull/1#discussion_r${id}`,
      created_at: "2026-01-01T00:00:00Z",
    });
    let shown = [inline(11, "Why?"), inline(12, "Ok")];
    const { host, change } = await opened(
      {},
      {
        answer: (request) => {
          if (request.method === "GET" && request.path.includes("/pulls/1/comments"))
            return ok(shown);
          const answer = threads.respond(request) ?? replies.respond(request);
          return request.path.endsWith("/replies") && answer
            ? ok(inline(13, replies.replies.at(-1)!.body), 201)
            : answer;
        },
      },
    );
    expect(await host.threads!.list(change.ref)).toMatchObject({
      known: true,
      value: [
        { id: "RT_0", path: "a.ts", line: 3, resolved: false, comments: [{ id: "11" }] },
        { id: "RT_1", path: "b.ts", line: null, resolved: true, comments: [{ id: "12" }] },
      ],
    });
    expect(await host.threads!.reply(change.ref, "RT_0", "Fixed")).toMatchObject({
      state: "ready",
      value: { id: "13", body: "Fixed", thread: { id: "RT_0" } },
    });
    expect(replies.replies).toEqual([{ prNumber: 1, commentId: 11, body: "Fixed" }]);
    expect(await host.threads!.reply(change.ref, "RT_9", "Fixed")).toMatchObject({
      state: "refused",
    });
    expect(await host.threads!.resolve(change.ref, "RT_0")).toEqual({
      state: "ready",
      value: null,
    });
    expect(replies.resolved).toEqual(["RT_0"]);
    shown = shown.slice(1);
    expect(await host.threads!.list(change.ref)).toMatchObject({ known: false });
  });

  test("it adds labels, asks reviewers and attaches a picture, and says when it can't or doesn't know", async () => {
    const attachments = createFakePullRequestArtifactAttachments();
    const added: unknown[] = [];
    const { host, change, remote } = await opened(
      {},
      {
        answer: (request) => {
          const { query, variables } = (request.body ?? {}) as Record<string, never>;
          if (String(query).includes("query PullRequestLabels"))
            return ok({
              data: { repository: { pullRequest: { id: "PR" }, l0: { id: "L_bug" }, l1: null } },
            });
          if (String(query).includes("mutation AddPullRequestLabels")) {
            added.push(variables);
            return ok({ data: {} });
          }
          if (request.path.endsWith("/requested_reviewers")) return ok({}, 201);
          if (request.path === "/repos/acme/widgets") return ok({ id: 42, default_branch: "main" });
          return attachments.respond(request);
        },
      },
    );
    expect(await host.setLabels!(change.ref, ["bug"])).toEqual({ state: "ready", value: null });
    expect(await host.setLabels!(change.ref, ["bug", "nope"])).toMatchObject({
      state: "refused",
      message: expect.stringContaining("nope"),
    });
    expect(added).toEqual(Array(2).fill({ id: "PR", labels: ["L_bug"] }));
    expect(await host.requestReviewers!(change.ref, ["ada"])).toMatchObject({ state: "ready" });
    expect(remote.requests.at(-1)?.body).toEqual({ reviewers: ["ada"] });
    const file = { name: "a.png", contentType: "image/png", bytes: new Uint8Array([1]) };
    expect(await host.attach!(change.ref, file)).toEqual({
      state: "ready",
      value: { outcome: "attached", url: "https://github.com/user-attachments/assets/1" },
    });
    expect(attachments.grants[0]?.path).toContain("/repositories/42/pulls/1/");
    expect(
      await host.attach!(change.ref, { ...file, name: "a.txt", contentType: "text/plain" }),
    ).toMatchObject({ state: "ready", value: { outcome: "unsupported" } });
    const huge = { ...file, bytes: new Uint8Array(10 * 1024 * 1024 + 1) };
    expect(await host.attach!(change.ref, huge)).toMatchObject({
      state: "ready",
      value: { outcome: "unsupported", message: expect.stringContaining("over GitHub's limit") },
    });
    expect(attachments.calls).toEqual(["grant", "upload"]);
    attachments.assetId = 7;
    expect(await host.attach!(change.ref, file)).toMatchObject({ value: { id: "7" } });
    attachments.uploadAnswer = { status: 422, message: "Not an image" };
    expect(await host.attach!(change.ref, file)).toMatchObject({
      state: "refused",
      message: expect.stringContaining("Not an image"),
    });
    attachments.uploadAnswer = { status: 502 };
    expect(await host.attach!(change.ref, file)).toMatchObject({
      state: "ready",
      value: { outcome: "unknown" },
    });
    attachments.grantAnswer = { status: 502 };
    expect(await host.attach!(change.ref, file)).toMatchObject({ state: "unavailable" });
  });

  test("it reads code owners and who may push", async () => {
    let owners = "* @Acme/Core\n/src/ @ada bob@example.com\n/docs/\n";
    const { host } = await opened(
      {},
      {
        answer: ({ path }) => {
          if (path.includes("/contents/CODEOWNERS"))
            return ok({ encoding: "base64", content: Buffer.from(owners).toString("base64") });
          if (path.includes("/contents/")) return refuse(404, "Not Found");
          const login = /collaborators\/(\w+)\/permission/.exec(path)?.[1];
          if (login === "nobody") return refuse(404, "Not Found");
          if (login === "broken") return refuse(500, "Oops");
          return login ? ok({ permission: login, role_name: login }) : null;
        },
      },
    );
    const read = (...paths: string[]) => host.codeOwners!("acme/widgets", HEAD, paths);
    expect(await read("src/a.ts", "README.md", "docs/a.md")).toEqual({
      state: "ready",
      value: ["ada", "bob@example.com", "acme/core"],
    });
    owners = "!src @ada";
    expect(await read("src/a.ts")).toMatchObject({ state: "refused" });
    const access = async (login: string) => {
      const answer = await host.memberAccess!("acme/widgets", login);
      return answer.known ? answer.value : null;
    };
    expect(
      await Promise.all(["maintain", "triage", "none", "nobody", "broken"].map(access)),
    ).toEqual(["write", "read", "none", "none", null]);
  });

  test("merged changes are known only when GitHub showed them all", async () => {
    const since = Date.UTC(2026, 0, 1);
    const pull = (number: number) => ({
      number,
      title: "Done",
      html_url: `https://github.com/acme/widgets/pull/${number}`,
      merged_at: "2026-01-01T12:00:00Z",
      updated_at: "2026-01-01T12:00:00Z",
    });
    let page = [pull(4), { ...pull(5), merged_at: null }];
    const { host } = await opened(
      {},
      { answer: ({ path }) => (path.includes("state=closed") ? ok(page) : null) },
    );
    expect(await host.mergedSince!("acme/widgets", since)).toEqual({
      known: true,
      value: [
        {
          change: { repository: "acme/widgets", number: 4 },
          title: "Done",
          url: "https://github.com/acme/widgets/pull/4",
          mergedAt: Date.UTC(2026, 0, 1, 12),
        },
      ],
    });
    page = Array.from({ length: 100 }, (_, index) => pull(index + 1));
    expect(await host.mergedSince!("acme/widgets", since)).toMatchObject({ known: false });
  });

  test("runs and jobs are known only when none is missing", async () => {
    const jobs = [
      {
        id: 70,
        run_attempt: 2,
        name: "test",
        status: "completed",
        conclusion: "failure",
        steps: [{ name: "Set up", status: "completed", conclusion: "success" }],
      },
    ];
    let total = 2;
    const { host } = await opened(
      {},
      {
        answer: (request) =>
          request.path.includes("/actions/runs/7/attempts/2/jobs?")
            ? ok({ total_count: total - 1, jobs })
            : actions([run(7), run(8, { event: "schedule", conclusion: "odd" })], total)(request),
      },
    );
    const { checkRuns } = host;
    expect(await checkRuns!.runs("acme/widgets", HEAD)).toMatchObject({
      known: true,
      value: [
        { run: { runId: "7" }, event: "change", state: "passed", commit: HEAD },
        { run: { runId: "8" }, event: "other", state: "unknown" },
      ],
    });
    expect(await checkRuns!.jobs("acme/widgets", { runId: "7" }, 2)).toEqual({
      known: true,
      value: [
        { id: "70", name: "test", state: "failed", steps: [{ name: "Set up", state: "passed" }] },
      ],
    });
    total = 3;
    expect(await checkRuns!.runs("acme/widgets", HEAD)).toMatchObject({ known: false });
    expect(await checkRuns!.jobs("acme/widgets", { runId: "7" }, 2)).toMatchObject({
      known: false,
    });
    expect(await checkRuns!.runs("acme/widgets", "b".repeat(40))).toMatchObject({ known: false });
  });

  test("only the newest failed run starts again, with a token for that", async () => {
    const failed = { conclusion: "failure" };
    const lint = { path: ".github/workflows/lint.yml" };
    const { host, remote } = await opened(
      {},
      {
        answer: actions([
          run(9, failed),
          run(7, failed),
          run(6, { ...failed, ...lint }),
          run(8, lint),
        ]),
      },
    );
    expect(await host.checkRuns!.rerunFailed("acme/widgets", HEAD)).toEqual({
      state: "ready",
      value: [{ runId: "9" }],
    });
    const minted = remote.requests.filter(({ path }) => path.endsWith("/access_tokens"));
    expect(minted.at(-1)?.body).toMatchObject({ permissions: { actions: "write" } });

    const running = await opened(
      {},
      {
        answer: actions([run(9, failed), run(10, { ...lint, status: "queued", conclusion: null })]),
      },
    );
    expect(await running.host.checkRuns!.rerunFailed("acme/widgets", HEAD)).toMatchObject({
      state: "refused",
    });
  });

  test("a run that is over needs no cancelling, and a refusal shows", async () => {
    for (const [status, state] of [
      [202, "ready"],
      [409, "ready"],
      [403, "refused"],
      [502, "unavailable"],
    ] as const) {
      const { host } = await opened({}, { answer: actions([], 0, refuse(status, "Said GitHub")) });
      expect(await host.checkRuns!.cancel("acme/widgets", [{ runId: "7" }])).toMatchObject({
        state,
      });
    }
  });

  test("a check's log needs its job", async () => {
    const { host } = await opened(
      {},
      {
        answer: ({ path, accept }) =>
          path.endsWith("/actions/jobs/70/logs") && accept === "text" ? ok("1 failed") : null,
      },
    );
    const read = (jobId?: string) =>
      host.checkLogs!("acme/widgets", { runId: "7", ...(jobId ? { jobId } : {}) });
    expect(await read("70")).toEqual({ state: "ready", value: "1 failed" });
    expect(await read()).toMatchObject({ state: "refused" });
  });
});

test("the installed GitHub package opens a pull request, reads its checks and reviews and merges", async () => {
  const fixture = gitHubFixture();
  const { default: create } = await packagedPlugin("github");
  const parts = codeHostEngineOf((create as () => object)())!;
  parts.connect({
    host: codeHostRuntime,
    resolve: async () => ({
      appId: "7",
      clientId: "client",
      installationId: "5",
      privateKeyPem: privateKey,
    }),
  });
  const previous = globalThis.fetch;
  try {
    globalThis.fetch = (async (url, init) => {
      const parsed = new URL(String(url));
      const reply = await fixture.remote.client.request({
        method: init?.method as Request["method"],
        path: parsed.pathname + parsed.search,
        token: new Headers(init?.headers).get("Authorization")?.slice(7) ?? "",
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      });
      return Response.json(reply.body, { status: reply.status });
    }) as typeof fetch;
    const checks = await runCodeHostContract({ ...fixture, plugin: parts.plugin({}) });
    expect(checks.filter((check) => !check.ok)).toEqual([]);
    expect(checks).toHaveLength(14);
    expect(fixture.remote.pulls.some((pull) => pull.merged_at !== null)).toBe(true);
  } finally {
    globalThis.fetch = previous;
  }
});

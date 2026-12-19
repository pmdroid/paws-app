import { afterAll, describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Db } from "../src/db";
import type { GitHubApp } from "../src/github";
import { createRunnerArtifactStore } from "../src/runner-artifacts";
import type { RunnerControl } from "../src/runner-control";
import { createRunnerHttp } from "../src/runner-control";
import { createRunnerHealth } from "../src/runner-health";
import { createRunnerHelpers } from "../src/runner-helpers";
import { createRunnerInputStore } from "../src/runner-inputs";
import { createRunnerPlacementBrowser } from "../src/runner-placement";
import { createRunnerRepositoryAccess } from "../src/runner-repository-access";
import { createRepositoryCommandsHttp } from "../src/runner-repository-commands";
import { createRunnerResults } from "../src/runner-results";
import type { RunnerWork } from "../src/runner-work";
import { createRunnerWorkHttp } from "../src/runner-work";
import type { WorkspacePrincipal } from "../src/workspace";

const root = mkdtempSync(join(tmpdir(), "paws-runner-bodies-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const work = {} as RunnerWork;
const unusedStore = {} as Db;
const RUNNER = "01KAAAAAAAAAAAAAAAAAAAAAAA";
const GRANT = `Bearer ${"g".repeat(43)}`;
const principal: WorkspacePrincipal = {
  workspaceId: "workspace",
  userId: "admin",
  role: "admin",
  authenticatedAt: 0,
  teamIds: [],
};
const memberStore = {
  run: async () => ({ active: 1, revokedAt: null, role: "admin", ownerId: "admin" }),
} as unknown as Db;

const runnerWork = createRunnerWorkHttp(work);
const control = createRunnerHttp({} as RunnerControl);
const results = createRunnerResults({ store: unusedStore, work });
const artifacts = createRunnerArtifactStore({ root: join(root, "artifacts"), work });
const health = createRunnerHealth({ store: unusedStore, work });
const helpers = createRunnerHelpers({
  store: unusedStore,
  keyId: "paws",
  privateKey: generateKeyPairSync("ed25519").privateKey,
});
const inputs = createRunnerInputStore({ root: join(root, "inputs"), work });
const repositoryCommands = createRepositoryCommandsHttp({ store: unusedStore });
const repositoryAccess = createRunnerRepositoryAccess({
  work,
  github: {} as GitHubApp,
  installationForRepository: async () => null,
});
const placement = createRunnerPlacementBrowser({ store: memberStore });

type Answer = readonly [status: number, error: string];
type Route = {
  name: string;
  path: string;
  limit: number;
  headers?: Record<string, string>;
  handle: (request: Request) => Promise<Response | null>;
  oversize: Answer;
  invalid: Answer;
};

const denied = (error: string, status = 403): Pick<Route, "oversize" | "invalid"> => ({
  oversize: [status, error],
  invalid: [status, error],
});
const work403 = denied("Runner work request is denied or invalid.");
const results403 = denied("Runner result request is denied or invalid.");
const helpers403 = denied("Runner helper request is denied or invalid.");
const inputs403 = denied("Runner input request failed");
const commands403 = denied("Repository command request is denied or invalid.");
const controlBrowser403 = denied("Runner access denied or request is invalid.");

const routes: Route[] = [
  ...[
    ["/v1/heartbeat", 73_728],
    ["/v1/agent-credentials/current", 73_728],
    ["/v1/agent-credentials", 1_310_720],
    ["/v1/commands/c1/ack", 73_728],
    ["/v1/runs/r1/grant", 73_728],
  ].map(([path, limit]) => ({
    name: `runner-work ${path}`,
    path: path as string,
    limit: limit as number,
    handle: (request: Request) => runnerWork(request, RUNNER),
    ...work403,
  })),
  {
    name: "runner-work /v1/events",
    path: "/v1/events",
    limit: 6_324_224,
    headers: { authorization: GRANT },
    handle: (request) => runnerWork(request, RUNNER),
    ...work403,
  },
  {
    name: "runner-control /api/runner-enrollments",
    path: "/api/runner-enrollments",
    limit: 24_576,
    handle: (request) => control.hostEnrollment(request),
    ...denied("Runner enrollment request is invalid.", 400),
  },
  ...[
    "/api/runners/enrollments",
    `/api/runners/${RUNNER}/status`,
    `/api/runners/${RUNNER}/concurrency`,
    `/api/runners/${RUNNER}/repositories`,
    `/api/runners/${RUNNER}/coding-agents/claude/update`,
  ].map((path) => ({
    name: `runner-control ${path}`,
    path,
    limit: 24_576,
    handle: (request: Request) => control.browser(request, principal, []),
    ...controlBrowser403,
  })),
  {
    name: "runner-control /v1/certificate",
    path: "/v1/certificate",
    limit: 24_576,
    handle: (request) => control.runner(request, { fingerprint: "f", serial: "s", notAfter: 0 }),
    ...denied("Runner certificate renewal denied."),
  },
  ...["result", "answers", "follow-ups"].map((kind) => ({
    name: `runner-results /v1/runs/r1/${kind}`,
    path: `/v1/runs/r1/${kind}`,
    limit: 1_048_576,
    headers: { authorization: GRANT },
    handle: (request: Request) => results.fetch(request, RUNNER),
    ...results403,
  })),
  {
    name: "runner-artifacts /v1/runs/r1/artifacts",
    path: "/v1/runs/r1/artifacts",
    limit: 737_280,
    headers: { authorization: GRANT },
    handle: (request) => artifacts.fetch(request, RUNNER),
    ...denied("Runner artifact access is denied"),
  },
  {
    name: "runner-health /v1/health",
    path: "/v1/health",
    limit: 1_048_576,
    handle: (request) => health.fetch(request, RUNNER),
    ...denied("Runner health result was rejected."),
  },
  {
    name: "runner-health browser",
    path: `/api/runners/${RUNNER}/health`,
    limit: 131_072,
    handle: (request) => health.browser(request, principal),
    ...denied("Runner health request is unavailable."),
  },
  ...(
    [
      ["ack", 1_048_576],
      ["lease", 1_048_576],
      ["result", 1_048_576],
      ["repository-credential", 1_048_576],
    ] as const
  ).map(([kind, limit]) => ({
    name: `runner-helpers /v1/helper-commands/h1/${kind}`,
    path: `/v1/helper-commands/h1/${kind}`,
    limit,
    handle: (request: Request) => helpers.fetch(request, RUNNER),
    ...helpers403,
  })),
  ...["inputs", "context"].map((kind) => ({
    name: `runner-inputs /v1/runs/r1/${kind}/read`,
    path: `/v1/runs/r1/${kind}/read`,
    limit: 4096,
    headers: { authorization: GRANT },
    handle: (request: Request) => inputs.fetch(request, RUNNER),
    ...inputs403,
  })),
  ...(
    [
      ["grant", 4096],
      ["result", 1_200_000],
    ] as const
  ).map(([kind, limit]) => ({
    name: `runner-repository-commands /v1/repository-commands/c1/${kind}`,
    path: `/v1/repository-commands/c1/${kind}`,
    limit,
    handle: (request: Request) => repositoryCommands(request, RUNNER),
    ...commands403,
  })),
  {
    name: "runner-repository-access /v1/runs/r1/repository-credential",
    path: "/v1/runs/r1/repository-credential",
    limit: 4096,
    headers: { authorization: GRANT },
    handle: (request) => repositoryAccess(request, RUNNER),
    ...denied("Runner repository access is denied."),
  },
  {
    name: "runner-placement fix slots",
    path: `/api/runners/${RUNNER}/fix-slots`,
    limit: 4096,
    handle: (request) => placement(request, principal),
    oversize: [403, "Runner settings are too large."],
    invalid: [400, "Choose a valid number of fix slots."],
  },
  {
    name: "runner-placement policy",
    path: `/api/runners/${RUNNER}/policy`,
    limit: 4096,
    handle: (request) => placement(request, principal),
    oversize: [403, "Runner settings are too large."],
    invalid: [400, "Choose a valid setting."],
  },
];

function post(route: Route, body: string, headers: Record<string, string> = {}) {
  return new Request(`https://paws.example${route.path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...route.headers, ...headers },
    body,
  });
}

function overLimit(limit: number) {
  const body = JSON.stringify({ pad: "x".repeat(limit) });
  expect(Buffer.byteLength(body)).toBeGreaterThan(limit);
  return body;
}

async function answer(response: Response | null) {
  expect(response).not.toBeNull();
  return {
    status: response!.status,
    body: await response!.json(),
    cacheControl: response!.headers.get("cache-control"),
  };
}

const expected = ([status, error]: Answer) => ({
  status,
  body: { error },
  cacheControl: "no-store",
});

describe("runner routes refuse unreadable bodies with their own answer", () => {
  test.each(routes.map((route) => [route.name, route] as const))("%s", async (_name, route) => {
    const body = overLimit(route.limit);
    expect(await answer(await route.handle(post(route, body)))).toEqual(expected(route.oversize));
    expect(
      await answer(
        await route.handle(
          post(route, body, { "content-length": String(Buffer.byteLength(body)) }),
        ),
      ),
    ).toEqual(expected(route.oversize));
    expect(await answer(await route.handle(post(route, "{")))).toEqual(expected(route.invalid));
  });
});

test("runner-control refuses a malformed content length before reading", async () => {
  for (const route of routes.filter((entry) => entry.name.startsWith("runner-control"))) {
    const response = await route.handle(post(route, "{}", { "content-length": "2x" }));
    expect(await answer(response)).toEqual(expected(route.oversize));
  }
});

test("the retired Slack helper request endpoint is not routed", async () => {
  const request = new Request("https://paws.test/v1/helper-commands/h1/request", {
    method: "POST",
    body: "{}",
  });
  expect(await helpers.fetch(request, RUNNER)).toBeNull();
});

import { afterEach, beforeEach, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import type { Db } from "../src/db";
import { createFakeRepositoryConfigReader } from "../src/repository-config";
import { createRunnerWork, createRunnerWorkHttp } from "../src/runner-work";
import {
  RUNNER_PACKAGES_SETTINGS_PATH,
  handleRunnerPackagesSettingsRequest,
} from "../src/settings";
import { insertWorkItemSteps } from "./pglite-fixtures";
import { tempStore } from "./pglite";
import { insertRunnerSteps } from "./runner-dialect-seed";

const NOW = 1_800_000_000_000;
const DAY = 24 * 60 * 60 * 1000;

let db: Db;
let close: () => Promise<void>;
let audits: string[];
const reader = createFakeRepositoryConfigReader({
  "acme/api": "version: 1\nvm:\n  packages: [libxml2, ffmpeg]\n",
  "acme/web": "version: 1\nvm:\n  packages: [ffmpeg]\n",
  "acme/invalid": "version: 1\nvm:\n  packages: [Bad Name]\n",
  "acme/old": "version: 1\nvm:\n  packages: [imagemagick]\n",
});

const readVm = (repository: string) =>
  reader.read(repository).then(({ vm, error }) => ({ ...vm, error }));
beforeEach(async () => {
  ({ db, close } = await tempStore());
  audits = [];
  await db.run(function* (q) {
    for (const id of ["box", "host", "vm"]) yield* insertRunnerSteps(q, id);
    yield* q.exec(
      q.orm.insert(q.t.vmHost).values({ runnerId: "host", updatedAt: 0, updatedBy: "owner" }),
    );
    yield* insertWorkItemSteps(q, "PAS-1");
    yield* q.exec(
      q.orm.insert(q.t.issueVm).values({
        id: "vm-1",
        workspaceId: "acme",
        itemId: "PAS-1",
        memberUserId: "owner",
        provider: "host",
        hostRunnerId: "host",
        runnerId: "vm",
        state: "awake",
        createdAt: 0,
        stateAt: 0,
      }),
    );
  });
});

afterEach(() => close());

function call(method: string, runner: string, body?: unknown, role = "admin") {
  return handleRunnerPackagesSettingsRequest(
    new Request(`http://127.0.0.1${RUNNER_PACKAGES_SETTINGS_PATH}?runner=${runner}`, {
      method,
      headers: { "content-type": "application/json", "x-paws-csrf": "csrf" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    {
      store: db,
      csrfToken: "csrf",
      workspaceId: "acme",
      readVm,
      role,
      userId: "owner",
      audit: async (_action, subject) => {
        audits.push(subject);
      },
      now: () => NOW,
    },
  ) as Promise<Response>;
}

function heartbeat(runnerId: string, packages?: unknown, read = readVm) {
  const work = createRunnerWork({
    store: db,
    keyId: "fixture",
    privateKey: generateKeyPairSync("ed25519").privateKey,
    eventKey: Buffer.alloc(32, 7),
    readRepositoryVm: read,
    now: () => NOW,
  });
  return createRunnerWorkHttp(work)(
    new Request("https://runner.invalid/v1/heartbeat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(packages === undefined ? {} : { packages }),
    }),
    runnerId,
  ).then(async (response) => (await response!.json()) as { packages?: string[] });
}

test("a stored list goes out only in a direct runner's heartbeat reply", async () => {
  expect((await heartbeat("box")).packages).toEqual([]);
  for (const runner of ["box", "host", "vm"])
    expect((await call("PUT", runner, { packages: ["jq", "ffmpeg", "jq"] })).status).toBe(200);
  expect(audits[0]).toBe("Set the packages of runner box: jq, ffmpeg");
  expect((await heartbeat("box")).packages).toEqual(["jq", "ffmpeg"]);
  expect((await heartbeat("host")).packages).toBeUndefined();
  expect((await heartbeat("vm")).packages).toBeUndefined();
});

test("reported states replace the runner's rows and show in GET", async () => {
  await call("PUT", "box", { packages: ["jq", "ffmpeg"] });
  await heartbeat("box", [
    { name: "jq", state: "installed", version: "1.7", error: null },
    { name: "ffmpeg", state: "failed", version: null, error: "no such package" },
  ]);
  await heartbeat("box", [{ name: "jq", state: "installed", version: "1.7.1", error: null }]);
  const body = await (await call("GET", "box")).json();
  expect(body).toMatchObject({
    runnerId: "box",
    packages: ["jq", "ffmpeg"],
    updatedBy: "owner",
    updatedAt: NOW,
    states: [{ name: "jq", state: "installed", version: "1.7.1", error: null, reportedAt: NOW }],
  });
});

test("requested lists packages from repositories that ran on the runner in the last 30 days", async () => {
  expect((await heartbeat("box")).packages).toEqual([]);
  const ran = [
    ["PAS-2", "acme", "api", 0],
    ["PAS-3", "acme", "web", 29],
    ["PAS-4", "acme", "old", 40],
    ["PAS-5", "acme", "invalid", 1],
  ] as const;
  await db.run(function* (q) {
    for (const [itemId, owner, repo, daysAgo] of ran) {
      yield* insertWorkItemSteps(q, itemId);
      yield* q.exec(
        q.orm
          .insert(q.t.workItemRepository)
          .values({ itemId, owner, repo, remoteUrl: `https://github.com/${owner}/${repo}.git` }),
      );
      yield* q.exec(
        q.orm.insert(q.t.runnerExecutionUsage).values({
          commandId: `command-${itemId}`,
          runnerId: "box",
          ownerUserId: "owner",
          itemId,
          role: "implementer",
          purpose: "work",
          startedAt: NOW - daysAgo * DAY,
        }),
      );
    }
  });
  expect((await heartbeat("box")).packages).toEqual(["libxml2", "ffmpeg"]);
  await call("PUT", "box", { packages: ["jq", "ffmpeg"] });
  const stalled: ReturnType<typeof readVm> = new Promise(() => {});
  const reply = await heartbeat("box", undefined, (repo) =>
    repo === "acme/web" ? stalled : readVm(repo),
  );
  expect(reply).toMatchObject({ packages: ["jq", "ffmpeg", "libxml2"], leases: [], fenced: [] });
  const body = (await (await call("GET", "box")).json()) as { errors: unknown; requested: unknown };
  expect(body.errors).toEqual([
    { repository: "acme/invalid", error: expect.stringContaining("/vm/packages/0") },
  ]);
  expect(body.requested).toEqual([
    { name: "ffmpeg", repositories: ["acme/api", "acme/web"], listed: true, automatic: true },
    { name: "libxml2", repositories: ["acme/api"], listed: false, automatic: true },
  ]);
});

test("an invalid list gets 400, a member 403 and an unknown runner 404", async () => {
  expect((await call("PUT", "box", { packages: ["Bad Name"] })).status).toBe(400);
  const many = Array.from({ length: 201 }, (_, index) => `pkg${index}`);
  expect((await call("PUT", "box", { packages: many })).status).toBe(400);
  expect((await call("PUT", "box", { packages: many.slice(0, 200) })).status).toBe(200);
  expect((await call("PUT", "box", { packages: ["jq"] }, "member")).status).toBe(403);
  expect((await call("GET", "box", undefined, "member")).status).toBe(403);
  expect((await call("GET", "nope")).status).toBe(404);
  expect((await call("PUT", "nope", { packages: [] })).status).toBe(404);
  expect(audits).toHaveLength(1);
});

test("heartbeats read a repository's packages once per 10 minutes", async () => {
  await db.run(function* (q) {
    yield* insertWorkItemSteps(q, "PAS-2");
    yield* q.exec(
      q.orm
        .insert(q.t.workItemRepository)
        .values({
          itemId: "PAS-2",
          owner: "acme",
          repo: "api",
          remoteUrl: "https://github.com/acme/api.git",
        }),
    );
    yield* q.exec(
      q.orm.insert(q.t.runnerExecutionUsage).values({
        commandId: "command-PAS-2",
        runnerId: "box",
        ownerUserId: "owner",
        itemId: "PAS-2",
        role: "implementer",
        purpose: "work",
        startedAt: NOW,
      }),
    );
  });
  let clock = NOW;
  const reads: string[] = [];
  const work = createRunnerWork({
    store: db,
    keyId: "fixture",
    privateKey: generateKeyPairSync("ed25519").privateKey,
    eventKey: Buffer.alloc(32, 7),
    readRepositoryVm: (repository) => {
      reads.push(repository);
      return readVm(repository);
    },
    now: () => clock,
  });
  const beat = () =>
    createRunnerWorkHttp(work)(
      new Request("https://runner.invalid/v1/heartbeat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      }),
      "box",
    ).then(async (response) => ((await response!.json()) as { packages?: string[] }).packages);
  for (let beats = 0; beats < 3; beats++) expect(await beat()).toEqual(["libxml2", "ffmpeg"]);
  expect(reads).toEqual(["acme/api"]);
  clock += 10 * 60_000;
  expect(await beat()).toEqual(["libxml2", "ffmpeg"]);
  expect(reads).toEqual(["acme/api", "acme/api"]);
});

import { expect, test } from "bun:test";
import type { CommitBot } from "../src/core";
import type { RunnerCommand } from "../src/runner-protocol";
import {
  createRunnerRepositoryAccess,
  REMEMBERED_RUNS,
  rememberCommitBots,
} from "../src/runner-repository-access";
import { RunnerWorkFencedError, type RunnerWork } from "../src/runner-work";

const commit = "b".repeat(40);
const command = {
  id: "command",
  type: "run",
  addRepositories: true,
  repository: { id: "fixture/repository", baseSha: "a".repeat(40) },
} as unknown as RunnerCommand;
const post = (path: string, body: Record<string, unknown>) =>
  new Request(`https://paws.invalid${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${"t".repeat(43)}` },
    body: JSON.stringify({ generation: 1, ...body }),
  });

function fixture(
  granted?: (runId: string, repository: string) => Promise<{ commit: string } | null>,
) {
  const work = {
    authorizeAsync: async () => ({ command, branch: "paws/fixture" }),
  } as unknown as RunnerWork;
  const endpoint = createRunnerRepositoryAccess({ work, ...(granted ? { granted } : {}) });
  return {
    endpoint,
    add: (body: Record<string, unknown>) => endpoint(post("/v1/runs/run/repository", body), "r"),
  };
}

test("an added repository is named by its commit only when granted, at most five per run", async () => {
  const asked: string[] = [];
  const { add } = fixture(async (runId, repository) => {
    asked.push(`${runId} ${repository}`);
    return { commit };
  });
  const added = (await add({ repository: "acme/lib" }))!;
  expect([added.status, await added.json()]).toEqual([200, { commit }]);
  expect(asked).toEqual(["run acme/lib"]);
  for (const body of [{}, { repository: "acme" }, { repository: "acme/lib", access: "read" }])
    expect((await add(body))!.status).toBe(403);
  expect((await add({ repository: "fixture/repository" }))!.status).toBe(403);
  for (const name of ["two", "three", "four", "five", "two"])
    expect((await add({ repository: `acme/${name}` }))!.status).toBe(200);
  expect((await add({ repository: "acme/six" }))!.status).toBe(403);
  for (const granted of [undefined, async () => null])
    expect((await fixture(granted).add({ repository: "acme/lib" }))!.status).toBe(403);
});

test("no route hands a runner a token for the host", async () => {
  const { endpoint } = fixture(async () => ({ commit }));
  for (const path of ["/v1/runs/run", "/v1/repository-commands/run"])
    for (const access of ["read", "write"])
      expect(await endpoint(post(`${path}/repository-credential`, { access }), "r")).toBeNull();
});

test("an ended run's added repositories are forgotten once many runs have added one", async () => {
  const ended = new Set<string>();
  const work = {
    authorizeAsync: async () => ({ command, branch: "paws/fixture" }),
    currentAsync: async (runId: string) => {
      if (ended.has(runId)) throw new RunnerWorkFencedError("Runner work is unavailable.");
      return { command };
    },
  } as unknown as RunnerWork;
  const endpoint = createRunnerRepositoryAccess({ work, granted: async () => ({ commit }) });
  const add = async (runId: string, repository: string) =>
    (await endpoint(post(`/v1/runs/${runId}/repository`, { repository }), "runner"))!.status;
  for (const runId of ["live", "ended"])
    for (const name of ["one", "two", "three", "four", "five"])
      expect(await add(runId, `acme/${name}`)).toBe(200);
  ended.add("ended");
  for (let index = 0; index < REMEMBERED_RUNS; index++)
    expect(await add(`run-${index}`, "acme/one")).toBe(200);
  expect(await add("live", "acme/six")).toBe(403);
  expect(await add("ended", "acme/six")).toBe(200);
});

test("the commit bot is looked up once for each installation, and again after a failure", async () => {
  const bot: CommitBot = { login: "paws", name: "Paws", email: "paws@paws.invalid" };
  const lookups: string[] = [];
  let installation = "1";
  let fail = true;
  const botFor = rememberCommitBots({
    installationForRepository: async () => installation,
    async bot(repository) {
      lookups.push(repository);
      if (fail) throw new Error("GitHub is unavailable");
      return bot;
    },
  });
  await expect(botFor("acme/one")).rejects.toThrow("unavailable");
  fail = false;
  for (let index = 0; index < 3; index++) expect(await botFor("acme/one")).toEqual(bot);
  expect(lookups).toHaveLength(2);
  installation = "2";
  await botFor("acme/one");
  expect(lookups).toHaveLength(3);
});

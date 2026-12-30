import { deliverGitHub, type GitHubFixture } from "./github-delivery";
import type { GitHubResponse } from "../packages/plugin-github/src/host-fault";
import { generateKeyPairSync } from "node:crypto";
import { join } from "node:path";
import { expect, test } from "bun:test";
import {
  createLiveStatusProvider,
  handleStatusRequest,
  parseIssueDetailResponse,
} from "../src/dashboard";
import { FakeClock, JOB_KIND } from "../src/core";
import {
  bindWorkItemRepository,
  CI_HISTORY_PARALLEL,
  insertQueuedItem,
  JobLoop,
  listItemCiRunsSteps,
  listJobs,
  recordGitHubDelivery,
  type Db,
} from "../src/db";
import {
  createAppTokenProvider,
  createFakeCiRuns,
  type GitHubBinding,
  type GitHubClient,
} from "../packages/plugin-github/src/github";
import { setJournalSink } from "../src/journal";
import { acceptCodeHostDelivery, itemCiJob } from "../src/loop";
import { gitHubHost } from "./ci-host";
import { pgliteServer, tempStore } from "./pglite";
import { waitFor } from "./wait-for";

const owner = "acme";
const repo = "app";
const full_name = "acme/app";
const repository = { full_name };

async function seed(db: Db) {
  await insertQueuedItem(db, { id: "eng-1", sessionKey: "ses-1", now: 1 });
  await bindWorkItemRepository(db, "eng-1", {
    owner,
    repo,
    remoteUrl: "https://github.com/acme/app.git",
  });
}

function suiteDelivery(
  deliveryId: string,
  check_suite: { id: number; head_sha: string; head_branch?: string },
  action = "completed",
): GitHubFixture {
  return {
    deliveryId,
    event: "check_suite",
    payload: JSON.stringify({ repository, action, check_suite }),
  };
}

function tokenBinding(request: GitHubClient["request"]): GitHubBinding {
  return {
    appId: "",
    installationId: "",
    privateKeyPem: "",
    client: { request },
    tokenProvider: { mode: "token", tokenFor: async () => "ghs_fake" },
  };
}

function candidateRun(id: number, suiteId: number, head_sha: string) {
  return {
    id,
    head_sha,
    head_branch: "paws/eng-1",
    head_repository: repository,
    check_suite_id: suiteId,
    event: "pull_request",
    run_attempt: 1,
    status: "in_progress",
    conclusion: null as string | null,
    jobs: [],
    updated_at: "2026-12-04T00:17:00Z",
  };
}

const ciJobs = async (db: Db) =>
  (await listJobs(db)).filter((job) => job.queue === JOB_KIND.ciHistory);
const history = (db: Db) => db.run((q) => listItemCiRunsSteps(q, ["eng-1"]));

async function drain(worker: JobLoop) {
  while (await worker.tick([JOB_KIND.ciHistory]));
}

test("GitHub deliveries expose draft PR CI before Closeout", async () => {
  const { db, close } = await tempStore();
  try {
    await seed(db);
    const head_sha = "a".repeat(40);
    const candidate = {
      ...candidateRun(7, 17, head_sha),
      status: "completed",
      conclusion: "failure",
      jobs: [{ id: 99, name: "test (2/6)", conclusion: "failure" }],
    };
    const fake = createFakeCiRuns([candidate]);
    let runReads = 0;
    let jobReads = 0;
    let logReads = 0;
    const client: GitHubClient = {
      async request(request) {
        if (request.method === "POST") {
          const checks = fake.respond(request);
          if (checks) return checks;
          const { repositories, permissions } = request.body as {
            repositories: string[];
            permissions: Record<string, string>;
          };
          expect(repositories).toEqual([repo]);
          return {
            status: 201,
            body: {
              token: "ghs_fake",
              expires_at: new Date(Date.now() + 600_000).toISOString(),
              repository_selection: "selected",
              repositories: [{ name: repo, full_name }],
              permissions,
            },
          };
        }
        expect(request.token).toBe("ghs_fake");
        if (request.accept === "text") {
          logReads++;
          return {
            status: 200,
            body: [
              "test/a.test.ts:",
              "    at (test/b.test.ts:9:3)",
              "    at (test/a.test.ts:124:8)",
              "(fail) rejects invalid updates",
            ].join("\n"),
          };
        }
        if (request.path.includes("/jobs?")) {
          if (++jobReads === 1) return { status: 503, body: {} };
        } else runReads++;
        return fake.respond(request) ?? { status: 404, body: {} };
      },
    };
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const credentials = {
      appId: "1",
      installationId: "2",
      privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    };
    const tokenProvider = createAppTokenProvider({
      ...credentials,
      client,
      owner,
      repo,
      access: "read",
    });
    const binding = { ...credentials, client, tokenProvider };
    const worker = new JobLoop(db, new FakeClock(2), { backoffBaseMs: 0 });
    worker.register(
      JOB_KIND.ciHistory,
      itemCiJob(db, () => gitHubHost(binding)),
    );
    const deliver = (key: string, id: number, event = "check_suite", action = "completed") => {
      const suite = { id, head_sha };
      const payload = JSON.stringify({
        repository,
        action,
        ...(event === "check_suite"
          ? { check_suite: suite }
          : { check_run: { head_sha, check_suite: { id } } }),
      });
      return deliverGitHub(db, { deliveryId: key, event, payload }, 2);
    };
    const read = async () => {
      const request = new Request("http://127.0.0.1/api/issues/eng-1");
      const response = await handleStatusRequest(request, {
        provider: createLiveStatusProvider(db),
      });
      const parsed = parseIssueDetailResponse(await response!.json());
      if (!parsed.ok) throw new Error(parsed.error);
      expect(parsed.response.verdicts).toEqual([]);
      return parsed.response.ciRuns;
    };
    expect(await deliver("check-run", 17, "check_run")).toBe(true);
    expect(await deliver("check-run", 17, "check_run")).toBe(false);
    expect(await deliver("candidate", 17)).toBe(true);
    expect((await ciJobs(db)).map((job) => [job.status, job.payload])).toEqual([
      ["pending", { repository: full_name, suiteId: 17, head: head_sha, branch: null }],
    ]);
    expect(runReads).toBe(0);
    expect(await read()).toEqual([]);
    await drain(worker);
    expect((await ciJobs(db)).map((job) => [job.status, job.attempts])).toEqual([["done", 2]]);
    expect(jobReads).toBe(2);
    const tests = [{ name: "rejects invalid updates", location: "test/a.test.ts:124" }];
    expect(await read()).toMatchObject([
      { kind: "pull_request", attempt: 1, failedJobs: [{ name: "test (2/6)", tests }] },
    ]);
    expect(logReads).toBe(1);
    expect(await deliver("candidate", 17)).toBe(false);
    await drain(worker);
    expect(runReads).toBe(3);
    expect(jobReads).toBe(2);
    expect(logReads).toBe(1);
    const started = "2026-12-04T00:18:00Z";
    Object.assign(candidate, {
      run_attempt: 2,
      status: "in_progress",
      conclusion: null,
      run_started_at: started,
      updated_at: "2026-12-04T00:18:30Z",
    });
    await deliver("rerun", 17, "check_suite", "in_progress");
    await drain(worker);
    expect(await read()).toMatchObject([
      { kind: "pull_request", runId: 7, attempt: 2, updatedAt: started, failedJobs: [] },
    ]);
    const pull = {
      ...candidate,
      id: 8,
      check_suite_id: 18,
      head_branch: "paws/eng-1",
      event: "pull_request",
      run_attempt: 1,
      run_started_at: "2026-12-04T00:19:00Z",
      updated_at: "2026-12-04T00:19:00Z",
    };
    fake.runs.push(pull);
    await deliver("pull", 18, "check_suite", "requested");
    await drain(worker);
    expect(await read()).toMatchObject([{ kind: "pull_request", runId: 8, attempt: 1 }]);
  } finally {
    await close();
  }
});

test("a delivery that rolls back leaves no CI history job", async () => {
  const { db, close } = await tempStore();
  try {
    await seed(db);
    const delivery = suiteDelivery("rolled-back", { id: 17, head_sha: "a".repeat(40) });
    const dying = {
      ...db,
      transaction: (body: Parameters<Db["transaction"]>[0]) =>
        db.transaction(function* (q) {
          yield* body(q);
          throw new Error("died before commit");
        }),
    } as Db;
    await expect(deliverGitHub(dying, delivery, 1_000)).rejects.toThrow("died before commit");
    expect(await ciJobs(db)).toEqual([]);
    expect(await deliverGitHub(db, delivery, 1_000)).toBe(true);
    expect((await ciJobs(db)).map((job) => job.status)).toEqual(["pending"]);
  } finally {
    await close();
  }
});

test("a worker records the history after the web process that acknowledged it is killed", async () => {
  const server = await pgliteServer();
  try {
    await seed(server.store);
    const head_sha = "b".repeat(40);
    const delivery = suiteDelivery("killed-web", { id: 21, head_sha });
    const root = join(import.meta.dir, "..");
    const web = Bun.spawn(
      [
        "bun",
        "-e",
        `import { openPawsStore } from ${JSON.stringify(join(root, "src/db"))};
import { deliverGitHub } from ${JSON.stringify(join(root, "test/github-delivery"))};
const { store } = await openPawsStore({ url: process.env.PAWS_TEST_URL, pgliteDir: "" });
const accepted = await deliverGitHub(store, JSON.parse(process.env.PAWS_TEST_DELIVERY), 1000);
console.log(accepted ? "acknowledged" : "refused");
process.kill(process.pid, "SIGKILL");`,
      ],
      {
        cwd: root,
        env: {
          ...process.env,
          PAWS_TEST_URL: server.url,
          PAWS_TEST_DELIVERY: JSON.stringify(delivery),
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [stdout, stderr] = await Promise.all([
      new Response(web.stdout).text(),
      new Response(web.stderr).text(),
    ]);
    await web.exited;
    expect({ stdout: stdout.trim(), signal: web.signalCode }).toEqual({
      stdout: "acknowledged",
      signal: "SIGKILL",
    });
    expect(stderr).toBe("");
    const fake = createFakeCiRuns([
      { ...candidateRun(31, 21, head_sha), status: "completed", conclusion: "success", jobs: [] },
    ]);
    const worker = new JobLoop(server.store, new FakeClock(2_000), { workerId: "worker-2" });
    worker.register(
      JOB_KIND.ciHistory,
      itemCiJob(server.store, () =>
        gitHubHost(
          tokenBinding(async (request) => fake.respond(request) ?? { status: 404, body: {} }),
        ),
      ),
    );
    await drain(worker);
    expect(await history(server.store)).toMatchObject([
      { kind: "pull_request", runId: 31, head: head_sha, status: "completed" },
    ]);
    expect((await ciJobs(server.store)).map((job) => job.status)).toEqual(["done"]);
  } finally {
    await server.close();
  }
}, 60_000);

test("a replay and a newer state during an active read converge on the latest state", async () => {
  const { db, close } = await tempStore();
  try {
    await seed(db);
    const head_sha = "c".repeat(40);
    const run = candidateRun(41, 17, head_sha);
    const fake = createFakeCiRuns([run]);
    const firstRead = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<void>();
    let reads = 0;
    const binding = tokenBinding(async (request) => {
      const answer = structuredClone(fake.respond(request) ?? { status: 404, body: {} });
      if (request.path.includes("/actions/runs?") && ++reads === 1) {
        firstRead.resolve();
        await releaseFirst.promise;
      }
      return answer;
    });
    const loop = (workerId: string) => {
      const worker = new JobLoop(db, new FakeClock(1_000), { workerId });
      worker.register(
        JOB_KIND.ciHistory,
        itemCiJob(db, () => gitHubHost(binding)),
      );
      return worker;
    };
    const suite = { id: 17, head_sha };
    expect(await deliverGitHub(db, suiteDelivery("first", suite, "requested"), 1_000)).toBe(true);
    const first = loop("worker-1").tick([JOB_KIND.ciHistory]);
    await firstRead.promise;
    expect(await deliverGitHub(db, suiteDelivery("first", suite, "requested"), 1_000)).toBe(false);
    Object.assign(run, {
      status: "completed",
      conclusion: "success",
      updated_at: "2026-12-04T00:25:00Z",
    });
    expect(await deliverGitHub(db, suiteDelivery("newer", suite), 1_000)).toBe(true);
    expect((await ciJobs(db)).map((job) => [job.status, job.jobKey !== null])).toEqual([
      ["running", false],
      ["pending", true],
    ]);
    await drain(loop("worker-2"));
    expect(await history(db)).toMatchObject([{ status: "completed", conclusion: "success" }]);
    releaseFirst.resolve();
    await first;
    expect(reads).toBe(2);
    expect(await history(db)).toMatchObject([
      { runId: 41, attempt: 1, status: "completed", conclusion: "success" },
    ]);
    expect(await history(db)).toHaveLength(1);
    expect((await ciJobs(db)).map((job) => job.status)).toEqual(["done", "done"]);
  } finally {
    await close();
  }
});

test("a burst beyond the old in-memory limit is recorded with bounded GitHub reads", async () => {
  const { db, close } = await tempStore();
  const abort = new AbortController();
  try {
    await seed(db);
    const count = 210;
    const heads = Array.from({ length: count }, (_, i) => i.toString(16).padStart(40, "0"));
    const fake = createFakeCiRuns(heads.map((head, i) => candidateRun(1_000 + i, 2_000 + i, head)));
    let active = 0;
    let most = 0;
    const binding = tokenBinding(async (request): Promise<GitHubResponse> => {
      active++;
      most = Math.max(most, active);
      try {
        await new Promise((resolve) => setTimeout(resolve, 1));
        return fake.respond(request) ?? { status: 404, body: {} };
      } finally {
        active--;
      }
    });
    for (const [i, head] of heads.entries())
      expect(
        await deliverGitHub(db, suiteDelivery(`burst-${i}`, { id: 2_000 + i, head_sha: head }), 1),
      ).toBe(true);
    expect((await ciJobs(db)).filter((job) => job.status === "pending")).toHaveLength(count);
    const worker = new JobLoop(db, new FakeClock(2), { concurrency: 6, pollMs: 20 });
    worker.register(
      JOB_KIND.ciHistory,
      itemCiJob(db, () => gitHubHost(binding)),
    );
    const running = worker.run(abort.signal);
    await waitFor(async () => (await history(db)).length === count, {
      timeoutMs: 60_000,
      what: "every suite in the burst recorded",
      observe: async () => (await history(db)).length,
    });
    abort.abort();
    await running;
    expect(most).toBeLessThanOrEqual(CI_HISTORY_PARALLEL);
    expect(new Set((await ciJobs(db)).map((job) => job.status))).toEqual(new Set(["done"]));
  } finally {
    abort.abort();
    await close();
  }
}, 90_000);

test("transient GitHub errors are retried and exhausted retries leave a dead job", async () => {
  const { db, close } = await tempStore();
  const lines: string[] = [];
  const restore = setJournalSink((line) => lines.push(line));
  try {
    await seed(db);
    const head_sha = "d".repeat(40);
    const fake = createFakeCiRuns([{ ...candidateRun(51, 17, head_sha), status: "completed" }]);
    let failures = 2;
    const binding = tokenBinding(async (request) =>
      failures-- > 0
        ? { status: failures % 2 ? 403 : 503, body: {} }
        : (fake.respond(request) ?? { status: 404, body: {} }),
    );
    const worker = new JobLoop(db, new FakeClock(2), { backoffBaseMs: 0 });
    worker.register(
      JOB_KIND.ciHistory,
      itemCiJob(db, () => gitHubHost(binding)),
    );
    await deliverGitHub(db, suiteDelivery("flaky", { id: 17, head_sha }), 1);
    await drain(worker);
    expect((await ciJobs(db)).map((job) => [job.status, job.attempts])).toEqual([["done", 3]]);
    expect(await history(db)).toMatchObject([{ runId: 51, status: "completed" }]);

    failures = Number.POSITIVE_INFINITY;
    await deliverGitHub(db, suiteDelivery("down", { id: 17, head_sha }), 1);
    await drain(worker);
    const dead = (await ciJobs(db)).find((job) => job.status === "dead");
    expect(dead).toMatchObject({ attempts: 6, maxAttempts: 6 });
    expect(dead?.lastError).toContain("HTTP 503");
    expect(lines).toContainEqual(
      expect.stringContaining(`job ${dead!.id} ${JOB_KIND.ciHistory} dead`),
    );
  } finally {
    restore();
    await close();
  }
});

test("an older receipt repairs CI history on upgrade and remains visible on rollback", async () => {
  const { db, close } = await tempStore();
  try {
    await seed(db);
    const deliveryId = "pre-upgrade";
    const event = "check_suite";
    const head = "e".repeat(40);
    expect(await recordGitHubDelivery(db, { deliveryId, event }, 1)).toBe(true);
    expect(await deliverGitHub(db, suiteDelivery(deliveryId, { id: 17, head_sha: head }), 2)).toBe(
      false,
    );
    expect(
      await acceptCodeHostDelivery(
        db,
        {
          deliveryId,
          connection: "other-host",
          event: "build",
          repository: full_name,
          pullNumber: null,
          detail: {
            kind: "checks",
            source: "suite",
            commit: head,
            branches: [],
            suiteId: 17,
            origin: "native",
            completed: true,
            failed: false,
          },
        },
        3,
      ),
    ).toBe(false);
    expect(await recordGitHubDelivery(db, { deliveryId, event }, 4)).toBe(false);
    const jobs = await ciJobs(db);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.jobKey).toBe("ci-history:acme/app:17:" + head);
    expect(jobs[0]?.payload).toEqual({ repository: full_name, head, suiteId: 17, branch: null });
  } finally {
    await close();
  }
});

test("history ignores incomplete or conflicting suites and keeps the run's native suite identity", async () => {
  const { db, close } = await tempStore();
  try {
    await seed(db);
    const head = "a".repeat(40);
    const send = (deliveryId: string, check_run: unknown) =>
      deliverGitHub(
        db,
        {
          deliveryId,
          event: "check_run",
          payload: JSON.stringify({ repository, action: "completed", check_run }),
        },
        10,
      );
    await send("missing", { check_suite: { id: 1 } });
    await send("conflict", { head_sha: head, check_suite: { id: 2, head_sha: "b".repeat(40) } });
    await send("external", { head_sha: head, app: { slug: "other" }, check_suite: { id: 3 } });
    expect(await ciJobs(db)).toHaveLength(0);
    await send("nested", {
      check_suite: { id: 4, head_sha: head, app: { slug: "github-actions" } },
    });
    expect((await ciJobs(db)).map((job) => job.jobKey)).toEqual(["ci-history:acme/app:4:" + head]);
  } finally {
    await close();
  }
});

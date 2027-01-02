import { pawsPaths, sealGitHubAppFields } from "../src/config";
import { sealSecret } from "../src/credentials";
import { afterEach, expect, test } from "bun:test";
import { createHmac, generateKeyPairSync, randomBytes } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { JOB_KIND, type Checkpoint } from "../src/core";
import {
  applyWorkItemEvent,
  beginImplementRun,
  bindWorkItemRepository,
  getWorkItem,
  insertQueuedItem,
  listJobs,
  registerInstance,
  stopInstance,
  writeSecretSteps,
  type Db,
} from "../src/db";
import { questionEffects, worktreeBranch } from "../src/loop";
import { startFakeS3 } from "./fake-s3";
import { holdItemJob, leaseJobTo } from "./held-job";
import { tempHome } from "./helpers";
import { installPackagedPlugin } from "./packaged-plugin";
import { pgliteServer } from "./pglite";
import { seed } from "./pglite-fixtures";
import { findOpenQuestion } from "../src/questions";
import { saveAndStartWork } from "../src/work-start";
import { answerPg } from "./questions";
import { seedTestWorkspace, TEST_WORKSPACE, TEST_STARTER } from "./start-work";
import { waitFor } from "./wait-for";

const ROOT = new URL("..", import.meta.url).pathname;
const CONNECTION = "acme-connection";
const KEY = randomBytes(32).toString("base64");
const GITHUB_SECRET = "acme-github-webhook-secret";
const HEAD = "a".repeat(40);
const checkpoint: Checkpoint = { phase: "running", wipCommit: "wip", turn: 1, baseSha: "base" };
const INHERITED = ["PATH", "TMPDIR", "LANG", "TZ"];

type Spawned = Bun.Subprocess<"ignore", "pipe", "pipe">;
type Paws = { proc: Spawned; home: string; url: string; instance: string };
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function spawnPaws(role: "web" | "worker", shared: Record<string, string>): Promise<Paws> {
  const home = tempHome();
  const env: Record<string, string | undefined> = {};
  for (const name of INHERITED) if (process.env[name]) env[name] = process.env[name];
  Object.assign(env, shared, {
    HOME: home,
    PAWS_HOME: home,
    PAWS_PORT: "0",
    PAWS_HOST: "127.0.0.1",
    PAWS_ROLE: role,
    PAWS_STORAGE: "shared",
    PAWS_SECRET_KEY: KEY,
    PAWS_WEBHOOKS: "1",
    PAWS_SIGN_IN: "github",
    PAWS_PUBLIC_DASHBOARD: "1",
    PAWS_PUBLIC_URL: "https://paws.test",
    PAWS_PUBLIC_TLS: "proxy",
  });
  const proc = Bun.spawn(
    ["bun", "--no-env-file", "--preload", "./test/fixtures/external-fetch.ts", "src/index.ts"],
    {
      cwd: ROOT,
      env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  cleanups.push(async () => {
    proc.kill("SIGKILL");
    await proc.exited;
    rmSync(home, { recursive: true, force: true });
  });
  const reader = proc.stdout.getReader();
  const decoder = new TextDecoder();
  let text = "";
  for (;;) {
    const match = /paws ready · (http:\/\/127\.0\.0\.1:\d+)/.exec(text);
    if (match) {
      reader.releaseLock();
      const health = (await (await fetch(`${match[1]}/health`)).json()) as { instance: string };
      return { proc, home, url: match[1]!, instance: health.instance };
    }
    const chunk = await reader.read();
    if (chunk.done)
      throw new Error(`Paws did not print ready: ${text}${await new Response(proc.stderr).text()}`);
    text += decoder.decode(chunk.value);
  }
}

async function lose(paws: Paws) {
  paws.proc.kill("SIGKILL");
  await paws.proc.exited;
  rmSync(paws.home, { recursive: true, force: true });
}

function ciUpdate(deliveryId: string): Request {
  const body = JSON.stringify({
    action: "completed",
    check_suite: {
      id: 7001,
      head_sha: HEAD,
      head_branch: null,
      app: { slug: "github-actions" },
    },
    repository: { full_name: "acme/app" },
  });
  return new Request("http://127.0.0.1/webhooks/github", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-hub-signature-256": `sha256=${createHmac("sha256", GITHUB_SECRET).update(body).digest("hex")}`,
      "x-github-event": "check_suite",
      "x-github-delivery": deliveryId,
    },
    body,
  });
}

async function post(web: Paws, request: Request) {
  const response = await fetch(new URL(new URL(request.url).pathname, web.url), {
    method: "POST",
    headers: request.headers,
    body: await request.text(),
  });
  return { status: response.status, body: await response.json() };
}

function startFakeExternal(branch: () => string) {
  const calls: string[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const url = new URL(request.url);
      calls.push(`${request.method} ${url.pathname}`);
      if (/^\/api\.github\.com\/app\/installations\/\d+\/access_tokens$/.test(url.pathname)) {
        const { repositories = [], permissions = {} } = (await request.json()) as {
          repositories?: string[];
          permissions?: Record<string, string>;
        };
        return Response.json(
          {
            token: "ghs_acme",
            expires_at: new Date(Date.now() + 3_000_000).toISOString(),
            repository_selection: "selected",
            repositories: repositories.map((name) => ({ name, full_name: `acme/${name}` })),
            permissions,
          },
          { status: 201 },
        );
      }
      if (url.pathname === "/api.github.com/repos/acme/app/actions/runs")
        return Response.json({
          total_count: 1,
          workflow_runs: [
            {
              id: 901,
              path: ".github/workflows/ci.yml",
              html_url: "https://github.com/acme/app/actions/runs/901",
              event: "pull_request",
              run_attempt: 1,
              head_branch: branch(),
              head_sha: HEAD,
              status: "completed",
              conclusion: "success",
              updated_at: "2026-12-14T10:00:00Z",
              run_started_at: "2026-12-14T09:55:00Z",
              head_repository: { full_name: "acme/app" },
            },
          ],
        });
      if (url.pathname === "/api.github.com/repos/acme/app/actions/runs/901/attempts/1/jobs")
        return Response.json({ total_count: 0, jobs: [] });
      return Response.json({ message: "Not Found" }, { status: 404 });
    },
  });
  return { calls, url: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
}

async function saveApp(db: Db, home: string) {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const original = process.env.PAWS_SECRET_KEY;
  process.env.PAWS_SECRET_KEY = KEY;
  try {
    const installedApp = {
      installationId: "77",
      appId: "4242",
      clientId: "Iv1.acme",
      clientSecret: "acme-client-secret",
      privateKeyPem: privateKey.export({ type: "pkcs1", format: "pem" }).toString(),
      webhookSecret: GITHUB_SECRET,
    };
    const { name, ciphertext } = sealGitHubAppFields(home, installedApp);
    await db.run((q) => writeSecretSteps(q, name, ciphertext, null));
    const connected = `github-connect-${CONNECTION}`;
    const app = sealSecret(
      pawsPaths(home).secretsDir,
      connected,
      JSON.stringify({ ...installedApp, generation: 1 }),
    );
    await db.run((q) => writeSecretSteps(q, connected, app, null));
  } finally {
    if (original === undefined) delete process.env.PAWS_SECRET_KEY;
    else process.env.PAWS_SECRET_KEY = original;
  }
}

const jobsOf = async (db: Db, queue: string) =>
  (await listJobs(db)).filter((job) => job.queue === queue);

test("a web replaced after acknowledging and a killed worker lose no accepted work, files or deliveries", async () => {
  const s3 = startFakeS3();
  cleanups.push(() => s3.stop());
  const server = await pgliteServer({});
  cleanups.push(() => server.close());
  const db = server.store;
  let branch = "";
  const external = startFakeExternal(() => branch);
  cleanups.push(() => external.stop());
  const keys = tempHome();
  cleanups.push(() => rmSync(keys, { recursive: true, force: true }));
  const shared = {
    ...s3.env,
    PAWS_DATABASE_URL: server.url,
    PAWS_TEST_EXTERNAL_URL: external.url,
  };

  await saveApp(db, keys);
  await installPackagedPlugin(db, "github");
  const now = Date.now();
  await insertQueuedItem(db, { id: "acme-1", sessionKey: "acme-session", now });
  await seed(
    db,
    (q) =>
      q.orm
        .update(q.t.workItem)
        .set({ issueInstance: "linear" })
        .where(eq(q.t.workItem.id, "acme-1")),
    (q) =>
      q.orm
        .insert(q.t.workspaceRepository)
        .values({ workspaceId: "seed", repository: "acme/app", teamId: "team" }),
    (q) =>
      q.orm.insert(q.t.workspaceGithubConnection).values({
        ...{ workspaceId: "seed", generation: 1, secretId: CONNECTION, installationId: "77" },
        repositories: '["acme/app"]',
      }),
  );
  await bindWorkItemRepository(db, "acme-1", {
    owner: "acme",
    repo: "app",
    remoteUrl: "https://github.com/acme/app.git",
  });
  branch = worktreeBranch((await getWorkItem(db, "acme-1"))!);
  const { run } = await beginImplementRun(db, "acme-1", now, checkpoint);
  await applyWorkItemEvent(db, "acme-1", "lease_expired", { now });
  const placeholder = await registerInstance(db, {
    role: "worker",
    host: "acme",
    version: null,
    now,
  });
  const resumed = { runId: run.id, freshSession: true, checkpoint, reason: "process_restart" };
  const work = await holdItemJob(db, "acme-1", {
    ...{ by: placeholder.id, now, until: now + 600_000 },
    ...{ queue: JOB_KIND.resume, payload: resumed },
  });
  const firstWeb = await spawnPaws("web", shared);
  const ci = await post(firstWeb, ciUpdate("acme-github-1"));
  await lose(firstWeb);
  const atLoss = (await jobsOf(db, JOB_KIND.ciHistory)).map((job) => job.status);
  expect({ ci, atLoss }).toEqual({
    ci: { status: 200, body: expect.objectContaining({ ok: true }) },
    atLoss: ["pending"],
  });

  const workers = [await spawnPaws("worker", shared), await spawnPaws("worker", shared)] as const;
  const [owner] = workers;
  await leaseJobTo(db, work, owner.instance, now + 600_000);
  await stopInstance(db, placeholder.id, Date.now());
  await spawnPaws("web", shared);
  await waitFor(async () => (await jobsOf(db, JOB_KIND.ciHistory))[0]?.status === "done", {
    what: "a worker to finish the CI history job web queued",
    observe: async () => JSON.stringify(await jobsOf(db, JOB_KIND.ciHistory)),
    timeoutMs: 60_000,
  });
  const resumes = () =>
    jobsOf(db, JOB_KIND.resume).then((jobs) =>
      jobs.filter((job) => {
        const payload = job.payload as { reason?: string; runId?: string };
        return payload.reason === "process_restart" && payload.runId === run.id;
      }),
    );
  const resumesBeforeKill = (await resumes()).length;
  const killedAt = Date.now();
  await lose(owner);
  await leaseJobTo(db, work, owner.instance, Date.now());
  await waitFor(async () => (await resumes()).some((job) => job.status === "done"), {
    what: "the surviving worker to go on with the killed worker's job",
    observe: async () => JSON.stringify(await jobsOf(db, JOB_KIND.resume)),
    timeoutMs: 60_000,
  });
  // Invariant: Recovery cannot start a replacement agent without the original workspace.
  expect((await getWorkItem(db, "acme-1"))?.state).toBe("awaiting_input");
  const deliveries = await db.run((q) =>
    q.all(q.orm.select({ id: q.t.githubDelivery.deliveryId }).from(q.t.githubDelivery)),
  );
  const finished = (await jobsOf(db, JOB_KIND.ciHistory))[0]!;
  const ciRuns = await db.run((q) =>
    q.all(
      q.orm
        .select({
          itemId: q.t.itemCiRun.itemId,
          runId: q.t.itemCiRun.runId,
          kind: q.t.itemCiRun.kind,
        })
        .from(q.t.itemCiRun),
    ),
  );
  const externalCalls: Record<string, number> = {};
  for (const call of external.calls)
    if (/ \/(api\.github\.com\/repos|api\.linear\.app)\//.test(call))
      externalCalls[call] = (externalCalls[call] ?? 0) + 1;
  const evidence = {
    recoveryAttempts: (await getWorkItem(db, "acme-1"))?.recoveryAttempts,
    resumesBeforeKill,
    resume: (await resumes()).map((job) => ({
      status: job.status,
      attempts: job.attempts,
      afterKill: job.finishedAt! >= killedAt,
    })),
    githubDeliveries: deliveries.map((row) => row.id),
    ciHistory: {
      jobs: (await jobsOf(db, JOB_KIND.ciHistory)).length,
      statusAtLoss: atLoss[0],
      attempts: finished.attempts,
      runs: ciRuns,
    },
    externalCalls,
    homesLeft: [firstWeb.home, owner.home].filter((home) => existsSync(home)).length,
  };
  if (process.env.PAWS_EVIDENCE_DIR)
    await Bun.write(
      join(process.env.PAWS_EVIDENCE_DIR, "process-loss.json"),
      `${JSON.stringify(evidence, null, 2)}\n`,
    );
  expect(evidence).toEqual({
    recoveryAttempts: 0,
    resumesBeforeKill: 1,
    resume: [{ status: "done", attempts: 2, afterKill: true }],
    githubDeliveries: ["acme-github-1"],
    ciHistory: {
      jobs: 1,
      statusAtLoss: "pending",
      attempts: 1,
      runs: [{ itemId: "acme-1", runId: 901, kind: "pull_request" }],
    },
    externalCalls: {
      "GET /api.github.com/repos/acme/app": 1,
      "GET /api.github.com/repos/acme/app/actions/runs": 1,
      "GET /api.github.com/repos/acme/app/actions/runs/901/attempts/1/jobs": 1,
    },
    homesLeft: 0,
  });
}, 180_000);

test("losing two workers on local work asks once and the answer queues one resume", async () => {
  const s3 = startFakeS3();
  cleanups.push(() => s3.stop());
  const server = await pgliteServer({});
  cleanups.push(() => server.close());
  const db = server.store;
  const shared = {
    ...s3.env,
    PAWS_DATABASE_URL: server.url,
    PAWS_TEST_EXTERNAL_URL: "http://127.0.0.1:1",
  };
  await seedTestWorkspace(db, [
    { owner: "acme", repo: "widgets", remoteUrl: "https://example.invalid/acme/widgets.git" },
  ]);
  const owner = await spawnPaws("worker", shared);
  const now = Date.now();
  const started = await saveAndStartWork(db, {
    actor: { workspaceId: TEST_WORKSPACE, userId: TEST_STARTER },
    title: "Test recovery",
    brief: "Preserve a local session",
    repository: "acme/widgets",
    idempotencyKey: "form-1",
    now,
  });
  if (!started.ok) throw Error(started.refusal.message);
  const { id, sessionId } = started.item;
  expect(started.item.sessionKey).toBeNull();
  await beginImplementRun(db, id, now, checkpoint);
  await lose(owner);
  const next = await spawnPaws("worker", shared);
  await waitFor(async () => (await getWorkItem(db, id))?.recoveryAttempts === 1, {
    what: "Paws to recover the first worker",
    timeoutMs: 45000,
  });
  await lose(next);
  await spawnPaws("worker", shared);
  await waitFor(async () => (await findOpenQuestion(db, sessionId))?.reason === "restart", {
    what: "Paws to ask about restart",
    timeoutMs: 45000,
  });
  const at = Date.now();
  const reply = {
    sessionId,
    deliveryId: "reply",
    body: "Start again",
    answeredBy: TEST_STARTER,
    now: at,
  };
  const effects = questionEffects(db, { now: at });
  expect((await answerPg(db, reply, effects)).status).toBe("answered");
  expect((await answerPg(db, reply, effects)).status).toBe("duplicate");
  expect(
    (await jobsOf(db, JOB_KIND.resume)).filter((j) => j.jobKey?.startsWith("resume:answer:")),
  ).toHaveLength(1);
  expect(await findOpenQuestion(db, sessionId)).toBeNull();
}, 180000);

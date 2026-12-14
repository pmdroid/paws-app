import { afterEach, expect, test } from "bun:test";
import { createHash, createHmac, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { and, eq } from "drizzle-orm";
import { JOB_KIND, type Checkpoint } from "../src/core";
import {
  beginImplementRun,
  bindWorkItemRepository,
  claimRun,
  createRetro,
  getWorkItem,
  insertQueuedItem,
  listJobs,
  registerInstance,
  RUN_TAKEOVER_JOB,
  runOwner,
  saveArtifact,
  saveRetroSettingsRevision,
  stopInstance,
  storeArtifactObjectSteps,
  type Db,
} from "../src/db";
import { worktreeBranch } from "../src/loop";
import { createRetroArtifacts, createSharedRetroArtifactObjects } from "../src/retros";
import { requireSharedObjects, type SharedObjects } from "../src/shared-storage";
import { startFakeS3 } from "./fake-s3";
import { tempHome } from "./helpers";
import { pgliteServer } from "./pglite";
import { seed } from "./pglite-fixtures";
import { waitFor } from "./wait-for";

const ROOT = new URL("..", import.meta.url).pathname;
const KEY = randomBytes(32).toString("base64");
const LINEAR_SECRET = "acme-linear-webhook-secret";
const GITHUB_SECRET = "acme-github-webhook-secret";
const HEAD = "a".repeat(40);
const checkpoint: Checkpoint = { phase: "running", wipCommit: "wip", turn: 1, baseSha: "base" };
// Children see only these host variables; nothing else from the operator's shell or .env.
const INHERITED = ["PATH", "TMPDIR", "LANG", "TZ"];
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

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
    LINEAR_WEBHOOKS: "1",
    LINEAR_WEBHOOK_SECRET: LINEAR_SECRET,
    GITHUB_WEBHOOK_SECRET: GITHUB_SECRET,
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

function linearDelegation(deliveryId: string, now: number): Request {
  const body = JSON.stringify({
    organizationId: "org",
    oauthClientId: "client",
    appUserId: "app",
    webhookTimestamp: now,
    type: "AgentSessionEvent",
    action: "created",
    agentSession: { id: "acme-session", issue: { id: "acme-issue" } },
  });
  return new Request("http://127.0.0.1/webhooks/linear", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "linear-signature": createHmac("sha256", LINEAR_SECRET).update(body).digest("hex"),
      "linear-delivery": deliveryId,
    },
    body,
  });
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

async function withSharedObjects<T>(
  s3: Record<string, string>,
  use: (objects: SharedObjects) => Promise<T>,
): Promise<T> {
  const saved = { ...process.env };
  const home = tempHome();
  Object.assign(process.env, s3, { PAWS_SECRET_KEY: KEY });
  try {
    return await use(requireSharedObjects(home, join(home, "secrets")));
  } finally {
    rmSync(home, { recursive: true, force: true });
    for (const name of [...Object.keys(s3), "PAWS_SECRET_KEY"])
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
  }
}

async function linearArtifact(db: Db, objects: SharedObjects, artifactId: string) {
  const snapshot = new TextEncoder().encode("acme screenshot");
  await saveArtifact(
    db,
    {
      id: artifactId,
      itemId: "acme-1",
      runId: "run-1",
      path: "screenshot.png",
      displayName: "screenshot.png",
      mimeType: "image/png",
      sizeBytes: snapshot.byteLength,
      sha256: sha256(snapshot),
      state: "uploaded",
      assetUrl: null,
    },
    Date.now(),
  );
  await objects.write(`linear-artifacts/${artifactId}/0`, snapshot);
  await db.run((q) => storeArtifactObjectSteps(q, artifactId, `linear-artifacts/${artifactId}`));
  return sha256(snapshot);
}

async function retroDigest(db: Db, objects: SharedObjects) {
  await seed(db, (q) =>
    q.orm
      .insert(q.t.workspace)
      .values({ id: "ws", linearOrganizationId: "org", name: "Kyku", createdAt: 0 }),
  );
  const { revision } = await saveRetroSettingsRevision(db, {
    workspaceId: "ws",
    prompt: "Review {{digest}}",
    agentProfile: { agent: "codex" },
    repositories: ["acme/app"],
    outputLimits: {},
    executionLimits: {},
    schedule: {},
    createdBy: "admin",
    now: 1,
  });
  await createRetro(db, {
    id: "retro-1",
    workspaceId: "ws",
    windowStart: 0,
    windowEnd: 10,
    origin: "manual",
    settingsRevision: revision,
    now: 10,
  });
  const digest = new TextEncoder().encode('{"items":[]}');
  await createRetroArtifacts({
    store: db,
    objects: createSharedRetroArtifactObjects(objects),
  }).write({ retroId: "retro-1", kind: "digest", bytes: digest, now: 11 });
  return sha256(digest);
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
      if (url.pathname === "/api.github.com/repos/acme/app/actions/workflows/ci.yml/runs")
        return Response.json({
          workflow_runs: [
            {
              id: 901,
              check_suite_id: 7001,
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
        return Response.json({ jobs: [] });
      return Response.json({ message: "Not Found" }, { status: 404 });
    },
  });
  return { calls, url: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
}

function githubApp(dir: string) {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const keyPath = join(dir, "github-app.pem");
  writeFileSync(keyPath, privateKey.export({ type: "pkcs1", format: "pem" }), { mode: 0o600 });
  return {
    GITHUB_APP_ID: "4242",
    GITHUB_APP_INSTALLATION_ID: "77",
    GITHUB_APP_PRIVATE_KEY_PATH: keyPath,
    PAWS_GITHUB_CLIENT_ID: "Iv1.acme",
    PAWS_GITHUB_CLIENT_SECRET: "acme-client-secret",
  };
}

const jobsOf = async (db: Db, queue: string) =>
  (await listJobs(db)).filter((job) => job.queue === queue);

test("a web replaced after acknowledging and a killed run owner lose no accepted work, files or deliveries", async () => {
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
    ...githubApp(keys),
    PAWS_DATABASE_URL: server.url,
    PAWS_TEST_EXTERNAL_URL: external.url,
  };

  const now = Date.now();
  await insertQueuedItem(db, { id: "acme-1", sessionKey: "acme-session", now });
  await bindWorkItemRepository(db, "acme-1", {
    owner: "acme",
    repo: "app",
    remoteUrl: "https://github.com/acme/app.git",
  });
  branch = worktreeBranch((await getWorkItem(db, "acme-1"))!);
  const { run } = await beginImplementRun(db, "acme-1", now, checkpoint);
  // A live placeholder owns the run until the owner worker is up, so no worker's startup
  // recovery can resume it; the only resume allowed is the survivor's takeover after the kill.
  const placeholder = await registerInstance(db, {
    role: "worker",
    host: "acme",
    version: null,
    now,
  });
  await claimRun(db, run.id, placeholder.id);
  const artifactId = randomUUID();
  const writtenArtifact = await withSharedObjects(s3.env, (objects) =>
    linearArtifact(db, objects, artifactId),
  );

  // No worker runs yet, so nothing web acknowledged can be finished before web is lost.
  const firstWeb = await spawnPaws("web", shared);
  const delegation = await post(firstWeb, linearDelegation("acme-linear-1", Date.now()));
  const ci = await post(firstWeb, ciUpdate("acme-github-1"));
  await lose(firstWeb);
  const atLoss = (await jobsOf(db, JOB_KIND.ciHistory)).map((job) => job.status);
  expect({ delegation, ci, atLoss }).toEqual({
    delegation: { status: 200, body: { ok: true, duplicate: false } },
    ci: { status: 200, body: expect.objectContaining({ ok: true }) },
    atLoss: ["pending"],
  });

  const workers = [await spawnPaws("worker", shared), await spawnPaws("worker", shared)] as const;
  const [owner, survivor] = workers;
  await claimRun(db, run.id, owner.instance);
  await stopInstance(db, placeholder.id, Date.now());
  const web = await spawnPaws("web", shared);
  const replayed = await post(web, linearDelegation("acme-linear-1", Date.now()));
  const read = await fetch(`${web.url}/api/linear/artifacts/${artifactId}`);
  const served = sha256(new Uint8Array(await read.arrayBuffer()));

  await waitFor(async () => (await jobsOf(db, JOB_KIND.ciHistory))[0]?.status === "done", {
    what: "a worker to finish the CI history job web queued",
    observe: async () => JSON.stringify(await jobsOf(db, JOB_KIND.ciHistory)),
    timeoutMs: 60_000,
  });
  // Retros need a workspace row, which retires the env GitHub App the CI read uses, so the
  // digest is written once CI history is done and before the run's worker is lost.
  const writtenDigest = await withSharedObjects(s3.env, (objects) => retroDigest(db, objects));
  // The survivor runs the takeover's resume; with no runner enrolled it ends in a transient retry.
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
  await seed(db, (q) =>
    q.orm
      .update(q.t.job)
      .set({ runAt: Date.now() })
      .where(and(eq(q.t.job.queue, RUN_TAKEOVER_JOB), eq(q.t.job.status, "pending"))),
  );
  await waitFor(async () => (await runOwner(db, run.id)) !== owner.instance, {
    what: "a surviving worker to take over the killed worker's run",
    timeoutMs: 60_000,
  });
  const digest = await withSharedObjects(s3.env, (objects) =>
    createRetroArtifacts({ store: db, objects: createSharedRetroArtifactObjects(objects) }).read(
      "retro-1",
      "digest",
    ),
  );
  await waitFor(async () => (await resumes()).some((job) => job.status === "done"), {
    what: "the surviving worker to run the takeover's resume job",
    observe: async () => JSON.stringify(await jobsOf(db, JOB_KIND.resume)),
    timeoutMs: 60_000,
  });
  const inbox = await db.run((q) =>
    q.all(q.orm.select({ key: q.t.inboxEvent.dedupeKey }).from(q.t.inboxEvent)),
  );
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
    runOwner: (await runOwner(db, run.id)) === survivor.instance ? "survivor" : "other",
    recoveryAttempts: (await getWorkItem(db, "acme-1"))?.recoveryAttempts,
    resumesBeforeKill,
    resume: (await resumes()).map((job) => ({
      status: job.status,
      attempts: job.attempts,
      afterKill: job.createdAt >= killedAt,
    })),
    replayedDelegation: replayed,
    inbox: inbox.map((row) => row.key),
    githubDeliveries: deliveries.map((row) => row.id),
    ciHistory: {
      jobs: (await jobsOf(db, JOB_KIND.ciHistory)).length,
      statusAtLoss: atLoss[0],
      attempts: finished.attempts,
      runs: ciRuns,
    },
    externalCalls,
    files: {
      linearArtifact: { status: read.status, sha256: served },
      retroDigest: digest.ok ? sha256(digest.bytes) : digest.reason,
    },
    homesLeft: [firstWeb.home, owner.home].filter((home) => existsSync(home)).length,
  };
  if (process.env.PAWS_EVIDENCE_DIR)
    await Bun.write(
      join(process.env.PAWS_EVIDENCE_DIR, "process-loss.json"),
      `${JSON.stringify(evidence, null, 2)}\n`,
    );
  expect(evidence).toEqual({
    runOwner: "survivor",
    recoveryAttempts: 1,
    resumesBeforeKill: 0,
    resume: [{ status: "done", attempts: 1, afterKill: true }],
    replayedDelegation: { status: 200, body: { ok: true, duplicate: true } },
    inbox: ["session:acme-session:created"],
    githubDeliveries: ["acme-github-1"],
    ciHistory: {
      jobs: 1,
      statusAtLoss: "pending",
      attempts: 1,
      runs: [{ itemId: "acme-1", runId: 901, kind: "pull_request" }],
    },
    externalCalls: {
      "GET /api.github.com/repos/acme/app/actions/workflows/ci.yml/runs": 1,
      "GET /api.github.com/repos/acme/app/actions/runs/901/attempts/1/jobs": 1,
    },
    files: {
      linearArtifact: { status: 200, sha256: writtenArtifact },
      retroDigest: writtenDigest,
    },
    homesLeft: 0,
  });
}, 180_000);

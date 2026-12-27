import { afterEach, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import {
  beginImplementRun,
  getWorkItem,
  insertQueuedItem,
  putWorkspaceUser,
  runOwner,
  type Db,
} from "../src/db";
import { createShutdown, handleRestart, startAgain, watchForRestart } from "../src/restart";
import { commandToStartAgain } from "../src/restart/exec";
import { workspaceId } from "../src/workspace";
import { startFakeS3 } from "./fake-s3";
import { tempHome } from "./helpers";
import { localEnv, openLocalPaws } from "./local-paws";
import { storePlugin } from "./packaged-plugin";
import { pgliteServer, tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";
import { NOW, workspaceWithRunners } from "./runner-slot-fixture";
import { waitFor } from "./wait-for";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).toReversed()) await close();
});

async function freePort(): Promise<number> {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const { port } = probe;
  await probe.stop(true);
  return port!;
}

async function spawnPaws(env: Record<string, string>) {
  const port = await freePort();
  const proc = Bun.spawn([process.execPath, "src/index.ts"], {
    cwd: new URL("..", import.meta.url).pathname,
    env: { ...env, PAWS_PORT: String(port) },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  cleanups.push(async () => {
    proc.kill("SIGKILL");
    await proc.exited;
  });
  let said = "";
  const listen = async (stream: ReadableStream<Uint8Array>) => {
    const decoder = new TextDecoder();
    for await (const chunk of stream) said += decoder.decode(chunk, { stream: true });
  };
  void Promise.all([listen(proc.stdout), listen(proc.stderr)]);
  const starts = () => said.split("paws ready · ").length - 1;
  const started = (times: number) =>
    waitFor(() => starts() >= times || proc.exitCode !== null, {
      timeoutMs: 60_000,
      what: `start ${times} of Paws`,
      observe: () => said,
    }).then(() => expect(starts(), said).toBe(times));
  await started(1);
  return { proc, port, started, said: () => said };
}

const TRACKER = "@acme/paws-tracker";
async function storeTracker(db: Db, version: string, installedAt: number) {
  const code = new TextEncoder().encode(`export default () => ({
    label: "Acme",
    start() {}, callback() {}, disconnect() {}, provider() {},
    definition: {
      kind: "issue-provider", name: "acme-tracker", apiVersion: 1,
      implementationVersion: "${version}", needs: [],
      configSchema: { type: "object", additionalProperties: false },
    },
  });`);
  const manifest = {
    format: 1,
    package: TRACKER,
    version,
    id: "acme-tracker",
    kind: "issue-provider",
    label: "Acme",
    apiVersion: 1,
    needs: [],
    entry: "plugin.js",
    sha256: createHash("sha256").update(code).digest("hex"),
  };
  await storePlugin(db, manifest, code, installedAt);
}

type State = { refusal: string | null; instance: string; live: string[]; working: number };
type Listing = { needsRestart: boolean; plugins: { version: string; state: string }[] };

test("a local Paws starts again in its own process as often as asked, and Ctrl+C still stops it", async () => {
  const { proc, port, started } = await spawnPaws(localEnv(tempHome()));
  const seen = new Set<string>();
  for (const start of [2, 3]) {
    const paws = await openLocalPaws({ port });
    const pressed = await paws.request("/api/settings/restart", { method: "POST" });
    expect(pressed.status).toBe(202);
    const state = (await pressed.json()) as State;
    expect(state).toMatchObject({ refusal: null, live: [state.instance], working: 0 });
    seen.add(state.instance);
    await started(start);
  }
  const paws = await openLocalPaws({ port });
  const state = (await (await paws.request("/api/settings/restart")).json()) as State;
  expect(state.live).toEqual([state.instance]);
  expect(seen.add(state.instance).size).toBe(3);
  proc.kill("SIGINT");
  expect(await proc.exited).toBe(0);
}, 120_000);

test("every process on the database restarts with the new plugin, and running work goes on", async () => {
  const s3 = startFakeS3();
  cleanups.push(() => s3.stop());
  const database = await pgliteServer();
  cleanups.push(() => database.close());
  const db = database.store;
  await storeTracker(db, "1.0.0", 1);
  const env = {
    ...s3.env,
    PAWS_DATABASE_URL: database.url,
    PAWS_SECRET_KEY: randomBytes(32).toString("base64"),
    PAWS_STORAGE: "shared",
  };
  const web = await spawnPaws({ ...localEnv(tempHome()), ...env, PAWS_ROLE: "web" });
  const worker = await spawnPaws({ ...localEnv(tempHome()), ...env, PAWS_ROLE: "worker" });
  const paws = await openLocalPaws(web);
  const listing = async () =>
    (await (await paws.request("/api/settings/plugin-packages")).json()) as Listing;
  expect(await listing()).toMatchObject({
    needsRestart: false,
    plugins: [{ version: "1.0.0", state: "running" }],
  });

  await storeTracker(db, "1.1.0", 2);
  expect((await listing()).needsRestart).toBe(true);
  const now = Date.now();
  await insertQueuedItem(db, { id: "acme-1", sessionKey: "acme-1-session", now });
  const { run } = await beginImplementRun(db, "acme-1", now, {
    phase: "running",
    wipCommit: "wip",
    turn: 1,
    baseSha: "base",
  });
  const before = (await (await paws.request("/api/settings/restart")).json()) as State;
  expect(before.live).toHaveLength(2);
  expect(before.working).toBe(1);

  const presses = await Promise.all(
    [1, 2].map(() => paws.request("/api/settings/restart", { method: "POST" })),
  );
  expect(presses.map(({ status }) => status)).toEqual([202, 202]);
  await Promise.all([web.started(2), worker.started(2)]);

  const again = await openLocalPaws(web);
  const after = (await (await again.request("/api/settings/restart")).json()) as State;
  expect(after.live).toHaveLength(2);
  expect(after.live.filter((id) => before.live.includes(id))).toEqual([]);
  expect(await (await again.request("/api/settings/plugin-packages")).json()).toMatchObject({
    needsRestart: false,
    plugins: [{ version: "1.1.0", state: "running" }],
  });
  expect((await getWorkItem(db, "acme-1"))!.state).not.toBe("needs_human");
  expect(before.live).not.toContain((await runOwner(db, run.id)) ?? "");
  expect(worker.said()).toContain("another process of this Paws was asked to");
  for (const { proc } of [web, worker]) {
    proc.kill("SIGTERM");
    expect(await proc.exited).toBe(0);
  }
  expect([web, worker].map(({ said }) => said().split("paws ready").length - 1)).toEqual([2, 2]);
}, 180_000);

async function fixture() {
  const { db, close } = await tempStore();
  cleanups.push(() => close());
  const { workspace, userId } = await workspaceWithRunners(db);
  let restarts = 0;
  let allowed = true;
  const call = (
    method: string,
    change: { userId?: string; csrf?: string; origin?: string; restart?: undefined } = {},
  ) =>
    handleRestart(
      new Request("http://127.0.0.1/api/settings/restart", {
        method,
        headers: {
          "x-paws-csrf": change.csrf ?? "token",
          origin: change.origin ?? "http://127.0.0.1",
        },
      }),
      {
        store: db,
        instanceId: "one",
        mayRestart: async () => allowed,
        restart: "restart" in change ? undefined : () => (restarts += 1),
        csrfToken: "token",
        now: () => NOW,
        principal: {
          workspaceId: workspace.id,
          userId: change.userId ?? userId,
        } as Parameters<typeof handleRestart>[1]["principal"],
      },
    );
  return {
    db,
    workspace,
    call,
    restarts: () => restarts,
    refuse: () => (allowed = false),
  };
}

test("only an admin's own page can restart Paws", async () => {
  const { db, workspace, call, restarts, refuse } = await fixture();
  let asked = 0;
  const check = await watchForRestart(db, () => (asked += 1));
  const member = await putWorkspaceUser(db, {
    id: workspaceId(),
    linearUserId: "member",
    name: "Member",
    email: "member@example.invalid",
  });
  await seed(db, (q) =>
    q.orm.insert(q.t.workspaceMember).values({
      workspaceId: workspace.id,
      userId: member,
      role: "member",
      source: "linear",
      active: 1,
      checkedAt: NOW,
    }),
  );
  for (const method of ["GET", "POST"])
    expect((await call(method, { userId: member })).status).toBe(403);
  expect((await call("POST", { csrf: "wrong" })).status).toBe(403);
  expect((await call("POST", { origin: "https://elsewhere.example" })).status).toBe(403);
  expect((await call("DELETE")).status).toBe(405);
  expect((await call("POST", { restart: undefined })).status).toBe(409);
  refuse();
  expect((await call("POST")).status).toBe(409);
  expect(((await (await call("GET")).json()) as State).refusal).toContain(
    "more than one workspace",
  );
  await check();
  expect(asked).toBe(0);
  expect(restarts()).toBe(0);
});

test("a press is written down, restarts this process and is seen once by the others", async () => {
  const { db, call, restarts } = await fixture();
  let asked = 0;
  const check = await watchForRestart(db, () => (asked += 1));
  expect((await call("POST")).status).toBe(202);
  await waitFor(() => restarts() === 1);
  await check();
  expect(asked).toBe(1);
  await (
    await watchForRestart(db, () => (asked += 1))
  )();
  expect(asked).toBe(1);
  const audit = await db.run((q) =>
    q.all(
      q.orm
        .select()
        .from(q.t.workspaceAccessAudit)
        .where(eq(q.t.workspaceAccessAudit.action, "paws.restart")),
    ),
  );
  expect(audit).toHaveLength(1);
});

test("the same command starts Paws again, without the options that Bun adds itself", () => {
  const current = {
    execPath: "/usr/bin/bun",
    argv: ["/usr/bin/bun", "/srv/paws/src/index.ts", "--no-tunnel"],
    execArgv: ["--smol", "--inspect"],
    env: { BUN_OPTIONS: "--smol" },
    binary: false,
  };
  const script = ["/srv/paws/src/index.ts", "--no-tunnel"];
  expect(commandToStartAgain(current)).toEqual(["/usr/bin/bun", "--inspect", ...script]);
  expect(commandToStartAgain({ ...current, env: {} })).toEqual([
    "/usr/bin/bun",
    "--smol",
    "--inspect",
    ...script,
  ]);
  expect(
    commandToStartAgain({
      ...current,
      execPath: "/usr/local/bin/paws",
      argv: ["bun", "/$bunfs/root/paws", "--no-tunnel"],
      execArgv: [],
      binary: true,
    }),
  ).toEqual(["/usr/local/bin/paws", "--no-tunnel"]);
});

test("a Paws that can't start again ends with an error, so a service starts it", () => {
  const exits: number[] = [];
  startAgain(
    () => {
      throw new Error("No such file.");
    },
    (code) => exits.push(code),
  );
  expect(exits).toEqual([1]);
});

function stops(stop: Parameters<typeof createShutdown>[0]["stop"]) {
  const ends: string[] = [];
  const { shutdown } = createShutdown({
    stop,
    exit: (code) => ends.push(`exit ${code}`),
    startAgain: () => ends.push("start"),
    limitMs: 20,
  });
  return { ends, shutdown };
}

test("a signal that comes while Paws stops for a restart stops it for good", async () => {
  const { ends, shutdown } = stops(async (code, done) => {
    setTimeout(() => shutdown(), 0);
    done(code);
  });
  shutdown(0, true);
  await waitFor(() => ends.length > 0);
  expect(ends).toEqual(["exit 0"]);
});

test("a restart can't undo a stop, and a second one changes nothing", async () => {
  const stopped = stops(async (code, done) => done(code));
  stopped.shutdown();
  stopped.shutdown(0, true);
  await waitFor(() => stopped.ends.length > 0);
  expect(stopped.ends).toEqual(["exit 0"]);
  const twice = stops(async (code, done) => done(code));
  twice.shutdown(0, true);
  twice.shutdown(0, true);
  await waitFor(() => twice.ends.length > 0);
  expect(twice.ends).toEqual(["start"]);
});

test("a stop that hangs doesn't keep Paws from starting again", async () => {
  const { ends, shutdown } = stops(() => new Promise(() => {}));
  shutdown(0, true);
  await waitFor(() => ends.length > 0);
  expect(ends).toEqual(["start"]);
});

test("a stop that fails still ends Paws", async () => {
  const { ends, shutdown } = stops(async () => {
    throw new Error("the database is gone");
  });
  shutdown();
  await waitFor(() => ends.length > 0);
  expect(ends).toEqual(["exit 1"]);
});

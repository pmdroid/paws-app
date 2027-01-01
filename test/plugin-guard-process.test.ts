import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { enqueueOutbox, listOutbox, type Db } from "../src/db";
import { workspaceId } from "../src/workspace";
import { tempHome } from "./helpers";
import { localEnv, openLocalPaws } from "./local-paws";
import { storePlugin } from "./packaged-plugin";
import { pgliteServer } from "./pglite";
import { waitFor } from "./wait-for";

const PACKAGE = "@acme/paws-stuck";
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

/* Why: The real program with a plugin that does what its event says. The file `broken` is its bug, so a test can fix it. */
async function site(atStart = "") {
  const database = await pgliteServer();
  cleanups.push(() => database.close());
  const db = database.store;
  const home = tempHome();
  const broken = join(home, "broken");
  const done = join(home, "done");
  const damage = () => writeFileSync(broken, "");
  damage();
  const code = new TextEncoder().encode(`
    import { appendFileSync, existsSync } from "node:fs";
    import { stat } from "node:fs/promises";
    const loop = () => { while (existsSync(${JSON.stringify(broken)})); };
    ${atStart}
    const work = {
      sync: loop,
      late: async () => { await stat(${JSON.stringify(broken)}); loop(); },
      hang: () => new Promise(() => {}),
      atStop: (paws) => new Promise(() => paws.signal.addEventListener("abort", loop)),
    };
    export default () => ({
      definition: {
        kind: "extension", name: "stuck", apiVersion: 1, implementationVersion: "1.0.0", needs: [],
      },
      on: { "review.completed": async (paws, { itemId }) => {
        appendFileSync(${JSON.stringify(done)}, itemId + " begins\\n");
        await work[itemId](paws);
        appendFileSync(${JSON.stringify(done)}, itemId + " done\\n");
      } },
    });`);
  const manifest = {
    ...{ format: 1, package: PACKAGE, version: "1.0.0", id: "stuck", kind: "extension" as const },
    ...{ label: "Stuck", apiVersion: 1, needs: [], entry: "plugin.js" },
    events: ["review.completed"],
    sha256: createHash("sha256").update(code).digest("hex"),
  };
  await storePlugin(db, manifest, code);
  const said = () => (existsSync(done) ? Bun.file(done).text() : Promise.resolve(""));
  return {
    ...{ db, said, damage },
    begun: (what: string) =>
      waitFor(async () => (await said()).includes(`${what} begins`), { timeoutMs: 20_000 }),
    repair: () => rmSync(broken),
    start: () => startProgram({ ...localEnv(home), PAWS_DATABASE_URL: database.url }),
    send: (itemId: string) => sendEvent(db, itemId),
  };
}

const sendEvent = (db: Db, itemId: string) =>
  enqueueOutbox(db, {
    target: "extension",
    op: "review.completed",
    idempotencyKey: `extension:${itemId}`,
    payload: {
      ...{ id: itemId, at: Date.now(), workspaceId, package: PACKAGE, plugin: "stuck" },
      ...{ settingsRevision: 0, data: { itemId, repository: "acme/app", head: "a", findings: [] } },
    },
  });

async function startProgram(env: Record<string, string>) {
  const port = await freePort();
  const proc = Bun.spawn(
    [process.execPath, "--preload", "./test/fixtures/short-plugin-guard.ts", "src/index.ts"],
    {
      cwd: new URL("..", import.meta.url).pathname,
      env: { ...env, PAWS_PORT: String(port) },
      ...{ stdin: "ignore", stdout: "pipe", stderr: "pipe" },
    },
  );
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
      ...{ timeoutMs: 60_000, what: `start ${times} of Paws`, observe: () => said },
    }).then(() => expect(starts(), said).toBe(times));
  await started(1);
  const listed = async () => {
    const paws = await openLocalPaws({ port });
    const answer = await paws.request("/api/settings/plugin-packages");
    return ((await answer.json()) as { plugins: { state: string; problem: string | null }[] })
      .plugins[0]!;
  };
  const turnOn = async () => {
    const paws = await openLocalPaws({ port });
    return paws.request("/api/settings/plugin-packages", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ package: PACKAGE }),
    });
  };
  return { proc, started, starts, listed, turnOn, said: () => said };
}

test("a plugin that loops is turned off, Paws goes on, and an admin turns it on again", async () => {
  const { db, start, send, repair, begun, said } = await site();
  const paws = await start();
  expect((await paws.listed()).state).toBe("running");
  // Why: A computer that sleeps or a paused program stands still too, and that is no plugin's fault. The pause is longer than all limits of the guard, and nothing but the clock tells that.
  const paused = Date.now();
  paws.proc.kill("SIGSTOP");
  await waitFor(() => Date.now() - paused > 10_000, { timeoutMs: 15_000 });
  paws.proc.kill("SIGCONT");
  await paws.listed();
  expect(paws.starts()).toBe(1);

  await send("sync");
  await paws.started(2);
  const { state, problem } = await paws.listed();
  expect(state).toBe("turned_off");
  expect(problem).toContain('in "on.review.completed"');
  expect(paws.said()).toContain(`in the plugin ${PACKAGE} (on.review.completed)`);

  repair();
  expect((await paws.turnOn()).status).toBe(200);
  await waitFor(async () => (await paws.listed()).state === "running", { timeoutMs: 20_000 });
  expect((await paws.turnOn()).status).toBe(404);

  // Invariant: A listener that never answers doesn't hold up the stop, and its event keeps all its tries.
  await send("hang");
  await begun("hang");
  const stopped = Date.now();
  paws.proc.kill("SIGTERM");
  expect(await paws.proc.exited).toBe(0);
  expect(Date.now() - stopped).toBeLessThan(5_000);
  const event = (await listOutbox(db)).find(
    ({ idempotencyKey }) => idempotencyKey === "extension:hang",
  )!;
  expect(event.status).toBe("pending");
  expect(event.maxAttempts - event.attempts).toBe(5);
  expect(await said()).not.toContain("hang done");
}, 120_000);

test("a plugin that loops while it loads is turned off, and other loops end without a guess", async () => {
  const { start, send, damage, repair, begun } = await site("loop();");
  const paws = await start();
  const { state, problem } = await paws.listed();
  expect(state).toBe("turned_off");
  expect(problem).toContain("while it started");
  repair();
  expect((await paws.turnOn()).status).toBe(200);
  await waitFor(async () => (await paws.listed()).state === "running", { timeoutMs: 20_000 });

  damage();
  await send("late");
  await waitFor(() => paws.said().includes("the guard can't tell why"), { timeoutMs: 60_000 });
  repair();
  await paws.started(2);
  expect(paws.said()).toContain(`Plugins with unfinished work: ${PACKAGE}`);
  expect((await paws.listed()).state).toBe("running");

  await send("atStop");
  await begun("atStop");
  damage();
  paws.proc.kill("SIGTERM");
  await paws.proc.exited;
  expect(paws.proc.signalCode).toBe("SIGKILL");
  expect(paws.said()).toContain("got stuck while it stopped");
  expect(paws.starts()).toBe(2);
}, 120_000);

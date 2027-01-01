import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { enqueueOutbox, listOutbox, type Db } from "../src/db";
import { workspaceId } from "../src/workspace";
import { PACKAGE, pluginProgram } from "./plugin-program";
import { waitFor } from "./wait-for";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).toReversed()) await close();
});

const send = (db: Db, itemId: string) =>
  enqueueOutbox(db, {
    target: "extension",
    op: "review.completed",
    idempotencyKey: `extension:${itemId}`,
    payload: {
      ...{
        id: itemId,
        at: Date.now(),
        workspaceId: workspaceId(),
        package: PACKAGE,
        plugin: "stuck",
      },
      ...{ settingsRevision: 0, data: { itemId, repository: "acme/app", head: "a", findings: [] } },
    },
  });

const alive = (pid: number) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

test("Paws answers, restarts and stops while a plugin loops, and leaves no process behind", async () => {
  const { db, start, said } = await pluginProgram(
    cleanups,
    (home) => `
    import { appendFileSync } from "node:fs";
    export default () => ({
      definition: {
        kind: "extension", name: "stuck", apiVersion: 1, implementationVersion: "1.0.0", needs: [],
      },
      on: { "review.completed": () => {
        appendFileSync(${JSON.stringify(join(home, "done"))}, process.pid + " begins\\n");
        for (;;);
      } },
    });`,
    { kind: "extension", events: ["review.completed"] },
  );
  const looping = async () =>
    [...(await said()).matchAll(/^(\d+) begins$/gm)].map(([, pid]) => Number(pid));
  const looped = (times: number) =>
    waitFor(async () => (await looping()).length >= times, { timeoutMs: 30_000 });
  const paws = await start();
  await send(db, "one");
  await looped(1);
  const { request } = await paws.open();
  expect((await request("/api/settings/restart", { method: "POST" })).ok).toBe(true);
  await paws.started(2);
  expect(alive((await looping())[0]!)).toBe(false);

  await looped(2);
  expect((await paws.listed()).state).toBe("running");
  const stopped = Date.now();
  paws.proc.kill("SIGTERM");
  expect(await paws.proc.exited).toBe(0);
  expect(Date.now() - stopped).toBeLessThan(5_000);
  const [, second] = await looping();
  await waitFor(() => !alive(second!), { timeoutMs: 5_000 });
  // Invariant: The stop of Paws is no failure of the plugin, so its event keeps all its tries.
  const [event] = await listOutbox(db);
  expect(event).toMatchObject({ status: "pending" });
  expect(event!.maxAttempts - event!.attempts).toBe(5);
}, 120_000);

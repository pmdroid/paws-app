import { afterEach, expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Db } from "../src/db";
import type { PluginDefinition } from "../src/plugins";
import type { openLocalPaws } from "./local-paws";
import { PACKAGE, pluginProgram } from "./plugin-program";
import { savePluginValues, workspaceSettings } from "./plugin-values";
import { waitFor } from "./wait-for";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).toReversed()) await close();
});

const definition: PluginDefinition = {
  ...{ kind: "secrets-provider", name: "stuck", apiVersion: 1, implementationVersion: "1.0.0" },
  needs: [],
  settings: workspaceSettings({ note: { type: "string" } }),
};

/* Why: Paws runs this kind itself. The plugin does what the file `what` says when an admin checks it. The file `broken` is its bug, so a test can fix it. */
async function site(atStart = "") {
  const program = await pluginProgram(
    cleanups,
    (home) => `
    import { appendFileSync, existsSync, readFileSync } from "node:fs";
    import { stat } from "node:fs/promises";
    const broken = ${JSON.stringify(join(home, "broken"))};
    const loop = () => { while (existsSync(broken)); };
    ${atStart}
    const work = {
      sync: loop,
      late: async () => { await stat(broken); loop(); },
      atStop: () => { process.on("SIGTERM", loop); },
    };
    export default () => ({
      definition: ${JSON.stringify(definition)},
      resolve: async () => ({ values: {}, missing: [] }),
      async check() {
        const what = readFileSync(${JSON.stringify(join(home, "what"))}, "utf8");
        appendFileSync(${JSON.stringify(join(home, "done"))}, what + " begins\\n");
        await work[what]();
        return [];
      },
    });`,
    { kind: "secrets-provider", settings: definition.settings },
  );
  const broken = join(program.home, "broken");
  const damage = () => writeFileSync(broken, "");
  damage();
  return { ...program, damage, repair: () => rmSync(broken) };
}

function sender(
  { db, home }: { db: Db; home: string },
  paws: { open: () => ReturnType<typeof openLocalPaws> },
) {
  return async (what: string) => {
    const { request, session } = await paws.open();
    await savePluginValues(db, definition, session.workspaceId, { note: "yes" });
    writeFileSync(join(home, "what"), what);
    // Why: A loop never answers.
    request("/api/settings/plugins", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: "secrets-provider:stuck" }),
    }).catch(() => undefined);
  };
}

test("a plugin that loops is turned off, Paws goes on, and an admin turns it on again", async () => {
  const program = await site();
  const paws = await program.start();
  const send = sender(program, paws);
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
  expect(problem).toContain('in "check"');
  expect(paws.said()).toContain(`in the plugin ${PACKAGE} (check)`);

  program.repair();
  expect((await paws.turnOn()).status).toBe(200);
  await waitFor(async () => (await paws.listed()).state === "running", { timeoutMs: 20_000 });
  expect((await paws.turnOn()).status).toBe(404);
}, 120_000);

test("a plugin that loops while it loads is turned off, and other loops end without a guess", async () => {
  const program = await site("loop();");
  const { damage, repair, begun } = program;
  const paws = await program.start();
  const send = sender(program, paws);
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

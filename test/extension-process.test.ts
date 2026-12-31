import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { startPluginProcess, type PluginProcess } from "../src/plugin-packages/extension-process";
import { PluginProcessEnded, type Extension } from "../src/plugins";

type Fn = (...args: unknown[]) => Promise<unknown>;
type Sample = {
  check: { run: Fn };
  data: { convert: Fn }[];
  page: { buttons: Record<string, { run: Fn }> };
};
const open: PluginProcess[] = [];
afterEach(() => {
  for (const process of open.splice(0)) process.retire();
});

const QUICK = { tickMs: 20, missed: 5 };
async function start(
  parts: string,
  options: Partial<Parameters<typeof startPluginProcess>[0]> = {},
) {
  const code = new TextEncoder().encode(
    `let count = 0; export default (host) => ({ definition: { kind: "extension", name: "sample", api: host.apiVersion }, ${parts} });`,
  );
  const process = await startPluginProcess({ name: "sample", code, ...options });
  open.push(process);
  return { process, plugin: process.plugin as Sample & Extension };
}
const failure = (work: Promise<unknown>) =>
  work.then(
    () => null,
    (error: Error) => error,
  );
const live = new AbortController().signal;

describe("a plugin's own process", () => {
  test("gives back what the plugin returned and runs its functions elsewhere", async () => {
    const { process: own, plugin } = await start(
      `check: { word: "own", async run(paws, input) { return { pid: process.pid, word: this.word, input, now: typeof paws.now(), env: Object.keys(process.env) }; } }`,
    );
    expect(own.of).toBe("extension");
    expect(plugin.definition).toMatchObject({ kind: "extension", name: "sample", api: 1 });
    process.env["PAWS_SAMPLE_SECRET"] = "hidden";
    const answer = (await plugin.check.run({ now: Date.now }, { list: [1, null] })) as {
      pid: number;
      env: string[];
    };
    delete process.env["PAWS_SAMPLE_SECRET"];
    expect(answer).toMatchObject({ word: "own", input: { list: [1, null] }, now: "number" });
    expect(answer.pid).not.toBe(process.pid);
    expect(answer.env.filter((name) => name.startsWith("PAWS_"))).toEqual([]);
  });

  test("asks Paws for each part, and files cross as files", async () => {
    const { plugin } = await start(
      `check: { async run(paws) {
        const file = await paws.evidence.store("a", new Blob(["before"], { type: "text/plain" }));
        const problem = await paws.data.add({}).catch((error) => error.name + ": " + error.message);
        return { text: await file.text(), type: file.type, problem };
      } }`,
    );
    const answer = await plugin.check.run({
      evidence: {
        store: async (name: string, file: Blob) =>
          new Blob([name, await file.text(), file.type], { type: "image/png" }),
      },
      data: {
        async add() {
          throw new TypeError("No such row.");
        },
      },
    });
    expect(answer).toEqual({
      text: "abeforetext/plain;charset=utf-8",
      type: "image/png",
      problem: "TypeError: No such row.",
    });
  });

  test("an error of Paws comes back as the same one, and the plugin's own as a copy", async () => {
    const { plugin } = await start(
      `check: { async run(paws, own) { if (own) throw new TypeError("Mine."); await paws.programs.run(); } }`,
    );
    const blocked = new (class Blocked extends Error {})("The program timed out.");
    const programs = { run: () => Promise.reject(blocked) };
    expect(await failure(plugin.check.run({ programs }, false))).toBe(blocked);
    expect(await failure(plugin.check.run({ programs }, true))).toMatchObject({
      ...{ name: "TypeError", message: "Mine." },
    });
  });

  test("a request from outside and its answer cross whole, and the request ends with its signal", async () => {
    const { plugin } = await start(
      `requests: async ({ member }, request) => {
        if (request.method === "GET") return new Promise((_done, stop) => request.signal.addEventListener("abort", () => stop(new Error("ended"))));
        const { title } = await request.json();
        const work = await member.work.add({ title });
        return Response.json({ work, url: request.url, may: member.may, kept: request.headers.get("mcp-session") }, { status: 201, headers: { "x-own": "1" } });
      }`,
    );
    const { requests } = plugin as unknown as { requests: Fn };
    const member = { may: { change: true }, work: { add: async (work: object) => work } };
    const url = "https://paws.example.com/requests/sample";
    const answer = (await requests(
      { member },
      new Request(url, {
        method: "POST",
        headers: { "mcp-session": "a" },
        body: '{"title":"Fix"}',
      }),
    )) as Response;
    expect(answer).toBeInstanceOf(Response);
    expect([answer.status, answer.headers.get("x-own")]).toEqual([201, "1"]);
    expect(await answer.json()).toEqual({
      ...{ work: { title: "Fix" }, url, may: { change: true }, kept: "a" },
    });
    const leaving = new AbortController();
    const waiting = requests({ member }, new Request(url, { signal: leaving.signal }));
    leaving.abort();
    expect((await failure(waiting))?.message).toBe("Plugin call interrupted.");
  });

  test("a plugin with parts for workflows doesn't stay in a process of its own", async () => {
    const { process: own, plugin } = await start(`workflows: { steps: { look: { run() {} } } }`);
    expect([own.of, plugin]).toEqual(["extension", null] as never);
  });

  test("a collection goes by its name, and a function can't be sent", async () => {
    const { plugin } = await start(
      `...(() => { const notes = { name: "notes", version: 2, schema: {}, convert: (value, from) => ({ ...value, from }) };
        return { data: [notes], check: { run: async (paws, what) => what === "add" ? paws.data.add(notes, "key") : what === "ask" ? paws.data.add({ key: () => 1 }) : { answer: () => 1 } } }; })()`,
    );
    const paws = { data: { add: async (...args: unknown[]) => args } };
    expect(await plugin.check.run(paws, "add")).toEqual([{ name: "notes" }, "key"]);
    expect(await plugin.data[0]!.convert({ a: 1 }, 1)).toEqual({ a: 1, from: 1 });
    expect((await failure(plugin.check.run(paws, "ask")))?.message).toBe(
      "Only data and files can be sent, not a function (0.key).",
    );
    expect((await failure(plugin.check.run(paws, "answer")))?.message).toBe(
      "Only data and files can be sent, not a function (answer).",
    );
  });

  test("an object with functions from Paws comes back as the same one, but only in its own call", async () => {
    const { plugin } = await start(
      `check: { async run(paws, press, how) {
        const shown = how === "copy" ? { ...press } : how === "earlier" ? globalThis.kept : press;
        globalThis.kept = press;
        press.row.title = "Changed by the plugin";
        return (await paws.start.work(shown, press.row)).title;
      } }`,
    );
    const press = Object.freeze({ row: { title: "Seen" }, change: async () => null });
    const taken: unknown[] = [];
    const work = async (shown: unknown, row: { title: string }) => {
      taken.push(shown);
      return row;
    };
    const run = (how: string) => plugin.check.run({ start: { work } }, press, how);
    expect(await run("press")).toBe("Changed by the plugin");
    expect(taken).toEqual([press]);
    expect(taken[0]).toBe(press);
    expect(press.row.title).toBe("Seen");
    for (const how of ["copy", "earlier"])
      expect((await failure(run(how)))?.message).toBe(
        "Only data and files can be sent, not a function (0.change).",
      );
    expect(taken).toHaveLength(1);
  });

  test("a stopped call answers at once and reaches nothing any more", async () => {
    const { plugin } = await start(
      `check: { async run(paws, what) {
        if (what === "late") return paws.report("late");
        await paws.report("started");
        if (!paws.signal.aborted) await new Promise((done) => paws.signal.addEventListener("abort", done));
        globalThis.late = await paws.report("after").catch((error) => error.message);
      } }, page: { buttons: { late: { run: async (paws) => { while (!globalThis.late) await paws.tick(); return globalThis.late; } } } }`,
    );
    const stop = new AbortController();
    const said: string[] = [];
    const error = await failure(
      plugin.check.run({
        signal: stop.signal,
        async report(note: string) {
          said.push(note);
          stop.abort();
        },
      }),
    );
    expect(error?.message).toBe("Plugin call interrupted.");
    expect(await plugin.page.buttons.late!.run({ tick: async () => null })).toBe(
      "This call is over.",
    );
    expect(said).toEqual(["started"]);
    expect(await failure(plugin.check.run({ signal: AbortSignal.abort() }))).not.toBeNull();
  });

  test("an endless loop ends the process, and the next call starts a new one", async () => {
    const reasons: string[] = [];
    const { plugin } = await start(
      `check: { async run(paws, loop) { count += 1; if (loop) for (;;); return count; } }`,
      { limits: QUICK, onEnd: (reason) => void reasons.push(reason) },
    );
    expect(await plugin.check.run({ signal: live }, false)).toBe(1);
    let ticks = 0;
    const timer = setInterval(() => (ticks += 1), 5);
    const [error, other] = await Promise.all([
      failure(plugin.check.run({ signal: live }, true)),
      failure(plugin.check.run({ signal: live }, false)),
    ]);
    clearInterval(timer);
    expect(error).toBeInstanceOf(PluginProcessEnded);
    expect(other).toBeInstanceOf(PluginProcessEnded);
    expect(ticks).toBeGreaterThan(5);
    expect(reasons).toEqual(["It didn't answer for 0.1 seconds."]);
    expect(await plugin.check.run({ signal: live }, false)).toBe(1);
  });

  test("a crash, an exit and too much memory end only the plugin", async () => {
    const reasons: string[] = [];
    const { plugin } = await start(
      `check: { async run(paws, how) {
        if (how === "crash") process.kill(process.pid, "SIGKILL");
        if (how === "exit") process.exit(3);
        if (how === "throw") setTimeout(() => { throw new Error("later"); });
        if (how === "grow") globalThis.kept = new Uint8Array(400 * 1024 * 1024).fill(1);
        await new Promise(() => {});
      } }`,
      {
        limits: { tickMs: 20, missed: 400, memory: 256 * 1024 * 1024 },
        onEnd: (reason) => void reasons.push(reason),
      },
    );
    for (const how of ["crash", "exit", "throw", "grow"])
      expect(await failure(plugin.check.run({}, how))).toBeInstanceOf(PluginProcessEnded);
    expect(reasons).toEqual([
      "It crashed (SIGKILL).",
      "It ended on its own (exit code 3).",
      "It ended on its own (exit code 1).",
      "It used more than 0.25 GB of memory.",
    ]);
  });

  test("a message to a process that just hung up is dropped", async () => {
    const spawn = spyOn(Bun, "spawn");
    try {
      const { plugin } = await start(
        `check: { async run(paws) { await paws.arrived(); await new Promise(() => {}); } }`,
      );
      const child = spawn.mock.results[0]!.value as ReturnType<typeof Bun.spawn>;
      const stop = new AbortController();
      const first = Promise.withResolvers<void>();
      const second = Promise.withResolvers<void>();
      const stopped = failure(
        plugin.check.run({ signal: stop.signal, arrived: () => first.resolve() }),
      );
      const other = failure(plugin.check.run({ arrived: () => second.resolve() }));
      await Promise.all([first.promise, second.promise]);
      // Why: Bun reports the closed channel only after this turn, and the abort is sent within it.
      child.disconnect();
      stop.abort();
      expect((await stopped)?.message).toBe("Plugin call interrupted.");
      expect(await other).toBeInstanceOf(PluginProcessEnded);
    } finally {
      spawn.mockRestore();
    }
  });

  test("a forgotten promise that fails doesn't end the plugin", async () => {
    const { plugin } = await start(
      `check: { async run(paws, forget) { if (forget) void Promise.reject(new Error("forgotten")); return process.pid; } }`,
    );
    const pid = await plugin.check.run({}, true);
    expect(await plugin.check.run({}, false)).toBe(pid);
  });

  test("a retired plugin finishes its calls and takes no new one", async () => {
    const { process: own, plugin } = await start(
      `check: { async run(paws) { const pid = process.pid; await paws.wait(); return pid; } }`,
    );
    const go = Promise.withResolvers<void>();
    const asked = Promise.withResolvers<void>();
    const running = plugin.check.run({
      wait() {
        asked.resolve();
        return go.promise;
      },
    });
    await asked.promise;
    own.retire();
    expect((await failure(plugin.check.run({})))?.message).toBe("The plugin was stopped.");
    go.resolve();
    expect(await running).toBeNumber();
  });

  test("says why a plugin can't start", async () => {
    const at = (text: string, loadMs?: number) =>
      failure(
        startPluginProcess({
          name: "sample",
          code: new TextEncoder().encode(text),
          ...(loadMs ? { loadMs } : {}),
        }),
      ).then((error) => error?.message);
    expect(await at("export const a = 1;")).toBe(
      "The plugin has no default export that is a function.",
    );
    expect(await at("export default () => { throw new Error('inside'); }")).toBe(
      "The plugin failed to start.",
    );
    expect(await at("for (;;);", 300)).toBe("The plugin took too long to start.");
    expect(await at("process.exit(4);")).toBe(
      "The plugin's process ended. It ended on its own (exit code 4).",
    );
    const other = await startPluginProcess({
      name: "sample",
      code: new TextEncoder().encode("export default () => ({ definition: { kind: 'stage' } });"),
    });
    other.retire();
    expect(other).toMatchObject({ of: "stage", plugin: null });
  });
});

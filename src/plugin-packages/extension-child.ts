import { writeFileSync } from "node:fs";
import {
  errorOf,
  failureOf,
  pack,
  unpack,
  type FromPlugin,
  type ToPlugin,
} from "./extension-messages";

/* Why: One plugin of the general kind runs in this process, so an endless loop or a crash in it never stops Paws.
 * Security: This limits accidents and not a harmful plugin. It runs as the same user as Paws. */

type Fn = (...args: unknown[]) => unknown;
type Waiting = { resolve: (value: unknown) => void; reject: (error: Error) => void };

const SETTINGS_ERROR = Symbol.for("paws.plugin-settings-error");
const functions = new Map<string, { run: Fn; owner: object }>();
const calls = new Map<number, AbortController>();
const given = new WeakMap<object, Readonly<{ call: number; by: string }>>();
const asks = new Map<number, Waiting>();
let collections: ReadonlySet<unknown> = new Set();
let lastAsk = 0;

const send = (message: FromPlugin) => {
  process.send!(message);
};

/* Why: Paws would wait for an answer that never comes. It starts this process again. */
function broken(error: unknown): never {
  console.error(error);
  process.exit(1);
}

/* Why: A plugin names a collection by handing over all of it, also its function `convert`. Paws knows the rest by the name. */
const named = (value: unknown) =>
  collections.has(value) ? { name: (value as { name: unknown }).name } : value;

function askFor(call: number, target: string): Fn {
  return async (...args) => {
    const packed = await pack(args.map(named), {
      given(value) {
        const from = given.get(value);
        return from?.call === call ? from.by : undefined;
      },
    });
    const ask = (lastAsk += 1);
    return new Promise((resolve, reject) => {
      asks.set(ask, { resolve, reject });
      send({ kind: "ask", call, ask, target, args: packed });
    });
  };
}

async function load({ code, apiVersion }: Extract<ToPlugin, { kind: "load" }>) {
  const address = URL.createObjectURL(
    new Blob([code as Uint8Array<ArrayBuffer>], { type: "text/javascript" }),
  );
  try {
    const module: { default?: unknown } = await import(address);
    if (typeof module.default !== "function")
      return send({ kind: "failed", why: "no_function", error: failureOf(null) });
    const plugin = (await module.default(
      Object.freeze({
        apiVersion,
        network: { readSecret: async () => null, settings: async () => ({}) },
        vm: { readKey: async () => null, vmId: async () => null },
      }),
    )) as
      | { definition?: { kind?: unknown }; data?: unknown; workflows?: unknown }
      | null
      | undefined;
    const of = String(plugin?.definition?.kind);
    if (of !== "extension" || plugin!.workflows !== undefined)
      return send({ kind: "loaded", of, plugin: null });
    if (Array.isArray(plugin!.data)) collections = new Set(plugin!.data);
    const described = await pack(plugin, {
      function: (name, fn, owner) => functions.set(name, { run: fn, owner }),
    });
    send({ kind: "loaded", of, plugin: described });
  } catch (error) {
    const why = error instanceof Error && SETTINGS_ERROR in error ? "settings" : "error";
    if (why === "error") console.error(error);
    send({ kind: "failed", why, error: failureOf(error) });
  } finally {
    URL.revokeObjectURL(address);
  }
}

async function run({ call, target, args }: Extract<ToPlugin, { kind: "call" }>) {
  const cancel = new AbortController();
  calls.set(call, cancel);
  try {
    const { run: fn, owner } = functions.get(target)!;
    const received = unpack(args, {
      function(name, holder) {
        given.set(holder, { call, by: name });
        return askFor(call, name);
      },
      signal: () => cancel.signal,
    }) as unknown[];
    const value = await pack(await fn.apply(owner, received));
    send({ kind: "done", call, value });
  } catch (error) {
    send({ kind: "threw", call, error: failureOf(error) });
  } finally {
    calls.delete(call);
  }
}

process.on("message", (message: ToPlugin) => {
  if (message.kind === "load") load(message).catch(broken);
  else if (message.kind === "call") run(message).catch(broken);
  else if (message.kind === "abort") calls.get(message.call)?.abort();
  else if (message.kind === "ping") send({ kind: "pong", memory: process.memoryUsage.rss() });
  else {
    const waiting = asks.get(message.ask);
    asks.delete(message.ask);
    if (message.kind === "answer") waiting?.resolve(unpack(message.value));
    else waiting?.reject(errorOf(message.error));
  }
});
process.on("disconnect", () => process.exit(0));
/* Why: A terminal and systemd send the signal that stops Paws to this process too. Paws still finishes its calls, and this process ends with it. */
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => undefined);
/* Why: Paws goes on after a forgotten promise fails, so a plugin does too. */
process.on("unhandledRejection", (error) => console.error(error));

try {
  // Why: When the machine runs out of memory, Linux ends the plugin before Paws.
  if (process.platform === "linux") writeFileSync("/proc/self/oom_score_adj", "1000");
} catch (error) {
  // Why: The plugin still has the limit that Paws watches.
  console.error("Linux doesn't end this plugin before Paws when memory runs out.", error);
}

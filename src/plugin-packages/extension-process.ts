import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { childArgs } from "../assets";
import { journal, journalCaught } from "../journal";
import { PLUGIN_API_VERSION, PluginProcessEnded } from "../plugins";
import {
  errorOf,
  failureOf,
  pack,
  unpack,
  type Failure,
  type FromPlugin,
  type ToPlugin,
} from "./extension-messages";
import { PluginPackageError } from "./manifest";
import { within } from "./within";

const CHILD = fileURLToPath(new URL("./extension-child.ts", import.meta.url));
const LOAD_MS = 10_000;
const GIGABYTE = 1024 ** 3;
const LIMITS = { tickMs: 1_000, missed: 10, memory: GIGABYTE };
/* Security: Paws' own environment holds its keys, so the plugin gets only what a program needs to reach the network. */
const ENVIRONMENT = [
  ...["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy"],
  ...["NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR", "TZ", "LANG", "LC_ALL", "TMPDIR"],
];

type Fn = (...args: unknown[]) => unknown;
type Call = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  functions: Map<string, Readonly<{ fn: Fn; owner: object }>>;
  /* Why: The errors of Paws' own parts. The plugin gets a copy of each, and Paws knows its own ones by their class. */
  refused: Error[];
};
type Running = Readonly<{
  send(message: ToPlugin): void;
  calls: Map<number, Call>;
  loaded: Promise<Extract<FromPlugin, { kind: "loaded" }>>;
  stop(): void;
}>;

const open = new Set<Bun.Subprocess>();
let closed = false;

/* Why: Paws restarts by replacing its own program, and its children live on. One in an endless loop would never notice.
 * Invariant: No plugin process starts after this. */
export async function stopPluginProcesses(): Promise<void> {
  closed = true;
  const ending = [...open].map((child) => {
    child.kill("SIGKILL");
    return child.exited;
  });
  await within(Promise.all(ending), 2_000, "A plugin process didn't end.");
}

export type PluginProcess = Readonly<{
  /* Invariant: The kind that the code says. `plugin` is null for each kind but the general one, and for one with parts for workflows. */
  of: string;
  /* Why: What the plugin returned. Each function in it calls the same one in the plugin's process. */
  plugin: unknown;
  /* Invariant: Takes no new process. The running one ends with its last call. */
  retire(): void;
}>;

const CHANNEL_CLOSED = "ERR_IPC_CHANNEL_CLOSED";

/* Why: The memory of a plugin that never answers is known only from outside. */
function memoryOf(pid: number): number | null {
  if (process.platform !== "linux") return null;
  try {
    const pages = /^VmRSS:\s+(\d+) kB$/m.exec(readFileSync(`/proc/${pid}/status`, "utf8"));
    return pages && Number(pages[1]) * 1024;
  } catch {
    // Why: It ended just now, and its exit says so.
    return null;
  }
}

/* Invariant: A plugin that lets an error of Paws through brings back that very error. */
const thrown = (failure: Failure, refused: readonly Error[]) =>
  refused.find((error) => Bun.deepEquals(failureOf(error), failure)) ?? errorOf(failure);

function loadProblem({ why, error }: Extract<FromPlugin, { kind: "failed" }>) {
  const text = {
    no_function: "The plugin has no default export that is a function.",
    // Why: The author has to know which setting to correct.
    settings: error.message,
    error: "The plugin failed to start.",
  }[why];
  return new PluginPackageError(text, why === "error" ? { cause: errorOf(error) } : {});
}

/* Invariant: At most one process runs per plugin. One that ended starts again with the next call, from the bytes that Paws checked. */
export async function startPluginProcess(options: {
  name: string;
  code: Uint8Array;
  loadMs?: number | undefined;
  limits?: Partial<typeof LIMITS>;
  /* Why: Called for each end that Paws didn't ask for, with the reason in plain words. */
  onEnd?: ((reason: string) => void) | undefined;
}): Promise<PluginProcess> {
  const { name, code, loadMs = LOAD_MS, onEnd } = options;
  const limits = { ...LIMITS, ...options.limits };
  let running: Running | null = null;
  let retired = false;
  let started = false;
  let lastCall = 0;

  function begin(): Running {
    if (closed) throw new Error("Paws is stopping.");
    const calls = new Map<number, Call>();
    const loaded = Promise.withResolvers<Extract<FromPlugin, { kind: "loaded" }>>();
    loaded.promise.catch(() => undefined);
    let ended = false;
    let unanswered = 0;
    const end = (reason: string | null) => {
      if (ended) return;
      ended = true;
      clearInterval(watch);
      clearTimeout(late);
      if (running === self) running = null;
      child.kill("SIGKILL");
      const error = new PluginProcessEnded(
        reason ? `The plugin's process ended. ${reason}` : "The plugin was stopped.",
      );
      loaded.reject(error);
      for (const { reject } of calls.values()) reject(error);
      calls.clear();
      // Why: The caller of the first start hears why it failed.
      if (reason === null || !started || closed) return;
      journal(`plugin process ended: ${name} reason=${reason}`);
      onEnd?.(reason);
    };
    // Why: Between its last word and its exit a process hears nothing. The exit then answers every call.
    const send = (message: ToPlugin) => {
      if (ended) return;
      try {
        child.send(message);
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === CHANNEL_CLOSED))
          throw error;
      }
    };
    const asked = async (of: Extract<FromPlugin, { kind: "ask" }>) => {
      const { ask, target, args } = of;
      const asking = calls.get(of.call);
      try {
        // Security: After its end, a call can't read or write anything any more.
        const functions = asking?.functions;
        const fn = functions?.get(target)?.fn;
        if (!functions || !fn) throw new Error("This call is over.");
        const given = (by: string) => functions.get(by)?.owner;
        const value = await pack(await fn(...(unpack(args, { given }) as unknown[])));
        send({ kind: "answer", ask, value });
      } catch (error) {
        if (error instanceof Error) asking?.refused.push(error);
        send({ kind: "refusal", ask, error: failureOf(error) });
      }
    };
    const child = Bun.spawn([process.execPath, ...childArgs("plugin-host", CHILD)], {
      cwd: "/",
      env: {
        ...Object.fromEntries(
          ENVIRONMENT.flatMap((key) => {
            const value = process.env[key];
            return value === undefined ? [] : [[key, value]];
          }),
        ),
        // Why: A plugin in an endless loop doesn't notice that Paws is gone.
        BUN_OPTIONS: "--no-orphans",
      },
      stdio: ["ignore", "inherit", "inherit"],
      serialization: "advanced",
      ipc(message: FromPlugin) {
        if (message.kind === "pong") {
          unanswered = 0;
          if (message.memory > limits.memory) end(tooMuch);
        } else if (message.kind === "loaded") loaded.resolve(message);
        else if (message.kind === "failed") {
          loaded.reject(loadProblem(message));
          end(started ? "It failed to start again." : null);
        } else if (message.kind === "ask")
          asked(message).catch((error: unknown) =>
            journalCaught(error, "pluginProcess.answer", null),
          );
        else {
          const waiting = calls.get(message.call);
          if (message.kind === "threw") waiting?.reject(thrown(message.error, waiting.refused));
          else waiting?.resolve(unpack(message.value));
        }
      },
      onExit(_child, exitCode, signal) {
        open.delete(child);
        end(signal ? `It crashed (${signal}).` : `It ended on its own (exit code ${exitCode}).`);
      },
    });
    open.add(child);
    const tooMuch = `It used more than ${limits.memory / GIGABYTE} GB of memory.`;
    // Invariant: Counts its own questions and not the time, so a Paws that was busy itself blames no plugin.
    const watch = setInterval(() => {
      if ((memoryOf(child.pid) ?? 0) > limits.memory) return end(tooMuch);
      if (unanswered >= limits.missed)
        return end(`It didn't answer for ${(limits.missed * limits.tickMs) / 1000} seconds.`);
      unanswered += 1;
      send({ kind: "ping" });
    }, limits.tickMs);
    const late = setTimeout(() => {
      loaded.reject(new PluginPackageError("The plugin took too long to start."));
      end("It took too long to start.");
    }, loadMs);
    watch.unref();
    child.unref();
    loaded.promise.then(
      () => clearTimeout(late),
      () => clearTimeout(late),
    );
    const self: Running = { send, calls, loaded: loaded.promise, stop: () => end(null) };
    send({ kind: "load", code, apiVersion: PLUGIN_API_VERSION });
    return self;
  }

  const leave = () => {
    if (retired && !running?.calls.size) running?.stop();
  };

  async function call(target: string, args: unknown[]): Promise<unknown> {
    if (retired) throw new Error("The plugin was stopped.");
    const own = (running ??= begin());
    const id = (lastCall += 1);
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();
    promise.catch(() => undefined);
    const functions: Call["functions"] = new Map();
    const signals: AbortSignal[] = [];
    const abort = () => {
      own.calls.delete(id);
      own.send({ kind: "abort", call: id });
      reject(new Error("Plugin call interrupted."));
    };
    own.calls.set(id, { resolve, reject, functions, refused: [] });
    try {
      const packed = await pack(args, {
        function: (at, fn, owner) => functions.set(at, { fn, owner }),
        signal(signal) {
          signal.throwIfAborted();
          signal.addEventListener("abort", abort, { once: true });
          signals.push(signal);
        },
      });
      await Promise.race([own.loaded, promise]);
      if (own.calls.has(id)) own.send({ kind: "call", call: id, target, args: packed });
      return await promise;
    } finally {
      for (const signal of signals) signal.removeEventListener("abort", abort);
      own.calls.delete(id);
      leave();
    }
  }

  const first = (running = begin());
  try {
    const { of, plugin } = await first.loaded;
    started = true;
    return {
      of,
      plugin:
        plugin &&
        unpack(plugin, {
          function:
            (target) =>
            (...args) =>
              call(target, args),
        }),
      retire() {
        retired = true;
        leave();
      },
    };
  } catch (error) {
    first.stop();
    if (error instanceof PluginProcessEnded) throw new PluginPackageError(error.message);
    throw error;
  }
}

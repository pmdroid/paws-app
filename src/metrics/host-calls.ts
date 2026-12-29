import { AsyncLocalStorage } from "node:async_hooks";
import { incrementCounter } from "./recorder";

type ReadinessRead = (head: string) => "wake" | "backstop" | "reread";
const callers = new AsyncLocalStorage<string>();
const readinessReads = new AsyncLocalStorage<ReadinessRead>();

export function githubCaller<T>(caller: string, run: () => T): T {
  return callers.getStore() === undefined ? callers.run(caller, run) : run();
}

export function githubCallerName(): string | undefined {
  return callers.getStore();
}

export function trackReadinessReads<T>(read: ReadinessRead, run: () => T): T {
  return readinessReads.run(read, run);
}

export function countReadinessRead<T>(head: string, read: () => T): T {
  const reason = readinessReads.getStore()?.(head) ?? "reread";
  incrementCounter("code_host.readiness_read", { reason });
  return githubCaller("checks", read);
}

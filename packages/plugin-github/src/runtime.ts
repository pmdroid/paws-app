import type { CodeHostRuntime } from "../../../src/plugins/api";

/* Invariant: All connections in this Paws use the same process services. No credentials or repository bindings live here. */
let services: CodeHostRuntime | undefined;
export function useHost(runtime: CodeHostRuntime): void {
  services = runtime;
}

export function host(): CodeHostRuntime {
  if (!services) throw new Error("Connect the GitHub plugin before using Git.");
  return services;
}

export function journal(line: string): void {
  services?.log(line);
}
export function journalCaught(...args: Parameters<CodeHostRuntime["caught"]>): void {
  services?.caught(...args);
}
export function githubCaller<T>(name: string, run: () => T): T {
  return services ? services.caller(name, run) : run();
}
export function githubCallerName(): string | undefined {
  return services?.callerName();
}
export function countReadinessRead<T>(head: string, run: () => T): T {
  return services ? services.readinessRead(head, run) : run();
}
export const defaultRecorder = {
  recordDuration(...args: Parameters<CodeHostRuntime["duration"]>) {
    services?.duration(...args);
  },
  incrementCounter(...args: Parameters<CodeHostRuntime["count"]>) {
    services?.count(...args);
  },
  setGauge(...args: Parameters<CodeHostRuntime["gauge"]>) {
    services?.gauge(...args);
  },
};
export type MetricsRecorder = typeof defaultRecorder;
export function statusClass(status: number | null): string {
  return status === null ? "network" : `${Math.floor(status / 100)}xx`;
}

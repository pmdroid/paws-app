import { AsyncLocalStorage } from "node:async_hooks";
import { statusClass, type MetricsRecorder } from "../metrics";

const callers = new AsyncLocalStorage<string>();
const installations = new Map<bigint | number, { installation: string; expiresAt: number }>();
const RATE_HEADERS = [
  ["github.rate_remaining", "x-ratelimit-remaining", 1],
  ["github.rate_limit", "x-ratelimit-limit", 1],
  ["github.rate_reset", "x-ratelimit-reset", 1000],
] as const;

export function githubCaller<T>(caller: string, run: () => T): T {
  return callers.getStore() === undefined ? callers.run(caller, run) : run();
}

export function githubCallerFor(path: string): string {
  return callers.getStore() ?? githubOperation(path);
}

export function rememberInstallationToken(token: string, installation: string, expiresAt: number) {
  const now = Date.now();
  for (const [key, entry] of installations) if (entry.expiresAt <= now) installations.delete(key);
  installations.set(Bun.hash(token), { installation, expiresAt });
}

export function githubInstallation(token: string): string {
  return installations.get(Bun.hash(token))?.installation ?? "app";
}

const TERMINAL = new Set(["refs", "ref", "branches", "contents", "compare", "labels", "tags"]);

export function githubOperation(path: string): string {
  const segments = (path.split("?")[0] ?? "").split("/").filter((segment) => segment !== "");
  const rest = segments[0] === "repos" ? segments.slice(3) : segments;
  const names: string[] = [];
  for (const segment of rest) {
    if (!/^[a-z][a-z_-]*$/.test(segment)) continue;
    names.push(segment);
    if (TERMINAL.has(segment) || names.length === 4) break;
  }
  return names.length === 0 ? (segments[0] ?? "root") : names.join(".");
}

export function observeGitHubCall(
  metrics: MetricsRecorder,
  { caller, token, resource = "core" }: { caller: string; token: string; resource?: string },
  started: number,
  status: number | null,
  rateLimited: boolean,
): void {
  const installation = githubInstallation(token);
  metrics.recordDuration(
    "github.call",
    { caller, installation, resource, status_class: statusClass(status) },
    performance.now() - started,
  );
  if (rateLimited) metrics.incrementCounter("github.rate_limited", { caller });
}

export function observeGitHubRemaining(
  metrics: MetricsRecorder,
  headers: Headers,
  token: string,
): void {
  const labels = {
    installation: githubInstallation(token),
    resource: headers.get("x-ratelimit-resource")?.trim() || "core",
  };
  for (const [name, header, scale] of RATE_HEADERS) {
    const value = headers.get(header)?.trim() ?? "";
    if (/^\d+$/.test(value)) metrics.setGauge(name, labels, Number(value) * scale);
  }
}

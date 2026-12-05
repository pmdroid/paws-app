import { chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { journalCaught } from "../journal";
import type { GitHubReadFailure } from "../runner-protocol";

export type GitHubReadSource = (sequence: number) => { token: string; expiresAt: number } | null;

/** Why the runner could not hand the worker a token, and where each reason is reported once. */
export type GitHubReadFailures = {
  read(): readonly GitHubReadFailure[];
  report(reason: GitHubReadFailure): void;
};

export type GitHubReadConfig = {
  directory: string;
  tokens(): readonly string[];
  /** Resolves true once a token is in gh's config, or false when `ms` pass without one. */
  delivered(ms: number, signal?: AbortSignal): Promise<boolean>;
  close(): void;
};

export function openGitHubReadConfig(
  directory: string,
  read: GitHubReadSource,
  intervalMs = 5_000,
  maxTokens = 64,
  failures?: GitHubReadFailures,
): GitHubReadConfig {
  const reported = new Set<GitHubReadFailure>();
  const fail = (reason: GitHubReadFailure) => {
    if (reported.has(reason)) return;
    reported.add(reason);
    failures?.report(reason);
  };
  const poll = () => {
    try {
      for (const reason of failures?.read() ?? []) fail(reason);
    } catch (error) {
      journalCaught(error, "runner-worker.githubRead.failures", null);
    }
  };
  const take = (sequence: number) => {
    try {
      return read(sequence);
    } catch {
      fail("format");
      throw new Error("Could not read the GitHub credential");
    }
  };
  const store = (token: string) => {
    try {
      writeHosts(directory, token);
    } catch (error) {
      fail("write");
      throw error;
    }
  };
  let sequence = 0;
  rmSync(directory, { recursive: true, force: true });
  mkdirSync(directory, { mode: 0o700 });
  chmodSync(directory, 0o700);
  const tokens: string[] = [];
  const refresh = () => {
    poll();
    try {
      for (let candidate = maxTokens; candidate > sequence; candidate--) {
        const next = take(candidate);
        if (!next) continue;
        store(next.token);
        tokens.push(next.token);
        sequence = candidate;
        return;
      }
    } catch (error) {
      journalCaught(error, "runner-worker.githubRead.refresh", null);
    }
  };
  refresh();
  const timer = setInterval(refresh, intervalMs);
  timer.unref();
  return {
    directory,
    tokens: () => tokens,
    async delivered(ms, signal) {
      const until = Date.now() + ms;
      for (;;) {
        if (tokens.length > 0 || Date.now() >= until || signal?.aborted) break;
        await delay(Math.min(250, Math.max(0, until - Date.now())));
        refresh();
      }
      return tokens.length > 0;
    },
    close() {
      clearInterval(timer);
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

function writeHosts(directory: string, token: string): void {
  const temporary = join(directory, `.hosts-${randomUUID()}.yml`);
  const quoted = JSON.stringify(token);
  try {
    writeFileSync(
      temporary,
      [
        "github.com:",
        "    git_protocol: https",
        "    user: paws",
        `    oauth_token: ${quoted}`,
        "    users:",
        "        paws:",
        `            oauth_token: ${quoted}`,
        "",
      ].join("\n"),
      { mode: 0o600, flag: "wx" },
    );
    chmodSync(temporary, 0o600);
    renameSync(temporary, join(directory, "hosts.yml"));
  } finally {
    rmSync(temporary, { force: true });
  }
}

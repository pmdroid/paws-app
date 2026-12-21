/* Invariant: Run probes outside the candidate checkout so its configuration cannot alter trusted
 * policy code.
 */

import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { CommandRunResult, ResolvedRule } from "../types";
import {
  credentialSecrets,
  scrubCommandEnv,
  withPullRequestDraft,
  type PullRequestDraft,
} from "./env";
import { porcelain, readHead, spawnArgv } from "./exec";
import type { CloseoutOutputStream } from "./progress";
import { scrubText } from "./scrub";
import { probeArgv } from "../rule-result";

export { probeArgv, probeArtifactPath } from "../rule-result";

export const PROBE_TIMEOUT_SECONDS = 120;

export function probeSha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export type ProbeExecution = CommandRunResult & {
  probeSha256: string;
  stdout: string;
  stderr: string;
};

export async function executeProbe(input: {
  rule: Pick<ResolvedRule, "exec" | "probe">;
  bytes: Uint8Array;
  base: string;
  head: string;
  checkout: string;
  timeoutSeconds: number;
  env?: NodeJS.ProcessEnv;
  onOutput?: (stream: CloseoutOutputStream, text: string, truncated: boolean) => void;
  pullRequest?: PullRequestDraft;
  signal?: AbortSignal;
}): Promise<ProbeExecution> {
  const secrets = credentialSecrets(input.env);
  const gitEnv = scrubCommandEnv(input.env);
  const scratch = mkdtempSync(join(tmpdir(), "paws-probe-"));
  try {
    const home = join(scratch, "home");
    const temp = join(scratch, "tmp");
    const program = join(scratch, "probe", basename(input.rule.probe));
    for (const dir of [home, temp, dirname(program)]) mkdirSync(dir, { mode: 0o700 });
    writeFileSync(program, input.bytes, { mode: 0o400 });
    const env = probeEnv(gitEnv, home, temp);
    const argv = [
      ...input.rule.exec,
      program,
      "--base",
      input.base,
      "--head",
      input.head,
      "--repo",
      input.checkout,
    ];
    const before = await porcelain(input.checkout, gitEnv);
    const started = Date.now();
    const tap = { secrets, ...(input.onOutput ? { onText: input.onOutput } : {}) };
    const spawned = await withPullRequestDraft(env, input.pullRequest, (childEnv) =>
      spawnArgv(argv, scratch, childEnv, input.timeoutSeconds, tap, undefined, {
        signal: input.signal,
      }),
    );
    const durationMs = Math.max(0, Date.now() - started);
    const after = await porcelain(input.checkout, gitEnv);
    const head = await readHead(input.checkout, gitEnv);
    return {
      argv: probeArgv(input.rule, input.base, input.head),
      exitCode: spawned.exitCode,
      timedOut: spawned.timedOut,
      dirty: !clean(before) || !clean(after),
      headMoved: head === null || head !== input.head.toLowerCase(),
      durationMs,
      truncated: spawned.truncated,
      artifacts: [],
      probeSha256: probeSha256(input.bytes),
      stdout: scrubText(spawned.stdout, secrets),
      stderr: scrubText(spawned.stderr, secrets),
    };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function clean(status: Buffer | null): boolean {
  return status !== null && status.length === 0;
}

function probeEnv(
  parent: Record<string, string>,
  home: string,
  temp: string,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(parent)) {
    if (key === "PAWS_HOME" || key.startsWith("XDG_")) continue;
    env[key] = value;
  }
  return { ...env, HOME: home, TMPDIR: temp, TMP: temp, TEMP: temp };
}

export type ProbeRunRequest = {
  rule: ResolvedRule;
  bytes: Uint8Array | undefined;
  base: string;
  head: string;
  checkout: string;
  argv: string[];
  timeoutSeconds: number;
  logFile: string;
  artifactPath: string;
  onOutput?: (stream: CloseoutOutputStream, text: string, truncated: boolean) => void;
  pullRequest?: PullRequestDraft;
};

export type ProbeRunResult = CommandRunResult & { probeSha256: string };

export type ProbeRunner = {
  runProbe(request: ProbeRunRequest): Promise<ProbeRunResult | undefined>;
};

export function createProbeRunner(options: { env?: NodeJS.ProcessEnv } = {}): ProbeRunner {
  return {
    async runProbe(request) {
      if (request.bytes === undefined) return undefined;
      const ran = await executeProbe({
        rule: request.rule,
        bytes: request.bytes,
        base: request.base,
        head: request.head,
        checkout: request.checkout,
        timeoutSeconds: request.timeoutSeconds,
        ...(options.env !== undefined ? { env: options.env } : {}),
        ...(request.onOutput ? { onOutput: request.onOutput } : {}),
        ...(request.pullRequest ? { pullRequest: request.pullRequest } : {}),
      });
      const { stdout, stderr, ...result } = ran;
      return { ...result, artifacts: [writeProbeLog(request, stdout, stderr)] };
    },
  };
}

export function writeProbeLog(
  request: Pick<ProbeRunRequest, "logFile" | "artifactPath">,
  stdout: string,
  stderr: string,
): { path: string; sha256: string } {
  const bytes = Buffer.from(`STDOUT\n${stdout}\nSTDERR\n${stderr}`, "utf8");
  mkdirSync(dirname(request.logFile), { recursive: true, mode: 0o700 });
  writeFileSync(request.logFile, bytes, { mode: 0o600 });
  return { path: request.artifactPath, sha256: probeSha256(bytes) };
}

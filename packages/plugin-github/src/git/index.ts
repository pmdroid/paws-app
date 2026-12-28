import { chmod, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { isCodeHostError, type CodeHostError, type GitExec } from "../../../../src/plugins/api";
import { host } from "../runtime";

export type { GitExec };

export class GitCommandError extends Error {
  readonly args: string[];
  readonly stderr: string;
  constructor(args: string[], stderr: string, message = `git ${args.join(" ")} failed`) {
    super(message);
    this.name = "GitCommandError";
    this.args = args;
    this.stderr = stderr;
  }
}

export function isGitCommandError(error: unknown): error is GitCommandError {
  return (
    error instanceof Error &&
    "stderr" in error &&
    typeof error.stderr === "string" &&
    "args" in error &&
    Array.isArray(error.args) &&
    error.args.every((arg) => typeof arg === "string")
  );
}

export function defaultGitExec(bin?: string): GitExec {
  return host().defaultGitExec(bin);
}

export function gitTempDirectory(prefix: string): Promise<string> {
  return host().gitTempDirectory(prefix);
}

const HELPER = `#!/bin/sh
if [ "$1" = "get" ]; then
  printf 'username=%s\\n' '$USERNAME'
  printf 'password=%s\\n' "$PAWS_GITHUB_TOKEN"
fi
`;

const GIT_ENV_KEYS = [
  "PATH",
  "HOME",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_NOSYSTEM",
  "GIT_SSL_CAINFO",
  "GIT_AUTHOR_NAME",
  "GIT_AUTHOR_EMAIL",
  "GIT_COMMITTER_NAME",
  "GIT_COMMITTER_EMAIL",
];

export function gitEnv(token?: string, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { PATH: "/usr/bin:/bin" };
  for (const key of GIT_ENV_KEYS) if (base[key] !== undefined) env[key] = base[key];
  env.GIT_TERMINAL_PROMPT = "0";
  if (token !== undefined) env.PAWS_GITHUB_TOKEN = token;
  return env;
}

/* Security: Run git with a one-shot credential helper. The token stays in the child environment.
 * It is not written into the helper file or git config.
 */
export async function withCredential<T>(
  token: string | null,
  gitExec: GitExec,
  fn: (helper: { argsPrefix: string[]; env: NodeJS.ProcessEnv; exec: GitExec }) => Promise<T>,
  options: {
    username?: string;
    tokenInFile?: boolean;
    sleep?: (ms: number) => Promise<void>;
  } = {},
): Promise<T> {
  const tokenInFile = options.tokenInFile === true;
  const username = options.username ?? "x-access-token";
  if (token !== null && /\s/.test(token))
    throw new Error("refusing to pass a token that contains whitespace");
  if (!/^[\w.@+-]+$/.test(username)) throw new Error("refusing an unsafe Git username");
  const dir = await gitTempDirectory("paws-git-");
  const helperPath = path.join(dir, "cred.sh");
  const tokenPath = path.join(dir, "token");
  const helper = HELPER.replace("$USERNAME", username);
  const script = tokenInFile
    ? helper.replace('"$PAWS_GITHUB_TOKEN"', `"$(cat '${tokenPath.replaceAll("'", "'\\''")}')"`)
    : helper;
  try {
    await writeFile(helperPath, script, { mode: 0o700 });
    await chmod(helperPath, 0o700);
    return await fn({
      argsPrefix: [
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "credential.helper=",
        ...(token === null ? [] : ["-c", `credential.helper=${helperPath}`]),
      ],
      env: gitEnv(tokenInFile ? undefined : (token ?? undefined)),
      exec: scrubGitErrors(
        token ?? "",
        host().publicationExec(
          gitExec,
          tokenInFile && token !== null ? { path: tokenPath, token } : undefined,
          options.sleep,
          (text) => redact(token ?? "", text),
        ),
      ),
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function git(
  cwd: string,
  args: string[],
  gitExec: GitExec = defaultGitExec(),
): Promise<string> {
  const result = await gitExec(args, { cwd, env: gitEnv() });
  return result.stdout.trim();
}

export function redact(token: string, text: string): string {
  const scrubbed = token.length === 0 ? text : text.split(token).join("[redacted]");
  return (
    scrubbed
      .replace(/\b(gh[pousr]_|github_pat_)[A-Za-z0-9_]+/g, "[redacted]")
      // Security: Whoever knows a runner's relay address can read the run's repository through it.
      .replace(/http:\/\/(?:paws:[^@\s]+@)?127\.0\.0\.1:\d+\/git\b/g, "Paws")
  );
}

/* Security: A temporary clone calls Git directly, outside the host's publication wrapper.
 * A transport can also reject with an ordinary error that would be retained as a cause.
 */
export function scrubGitErrors(token: string, execute: GitExec): GitExec {
  return async (args, options) => {
    try {
      return await execute(args, options);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const clean = redact(token, message);
      if (!isGitCommandError(error)) throw clean === message ? error : new Error(clean);
      const stderr = redact(token, error.stderr);
      if (stderr === error.stderr && clean === message) throw error;
      throw new GitCommandError(
        error.args.map((arg) => redact(token, arg)),
        stderr,
        clean,
      );
    }
  };
}

export function gitFailureReason(token: string, error: unknown): string {
  const stderr = isGitCommandError(error) ? error.stderr.trim() : "";
  const message = error instanceof Error ? error.message : String(error);
  return redact(token, stderr === "" ? message : stderr);
}

export function publicationRemote(url: string): void {
  if (path.isAbsolute(url)) return;
  const parsed = new URL(url);
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
    throw new Error(
      "publication requires an HTTPS URL without credentials or an absolute local path",
    );
  }
}

export async function remoteRefSha(input: {
  url: string;
  ref: string;
  cwd: string;
  token: string | null;
  username?: string;
  tokenInFile?: boolean;
  gitExec?: GitExec;
  sleep?: (ms: number) => Promise<void>;
}): Promise<string | null> {
  const { username, tokenInFile, sleep } = input;
  return withCredential(
    input.token,
    input.gitExec ?? defaultGitExec(),
    async (helper) => {
      const args = [...helper.argsPrefix, "ls-remote", input.url, input.ref];
      const { stdout } = await helper.exec(args, { cwd: input.cwd, env: helper.env });
      // Invariant: ls-remote matches the end of a name, so another ref can end in this one.
      const line = stdout.split("\n").find((entry) => entry.split("\t")[1] === input.ref);
      if (line === undefined) return null;
      const sha = line.split("\t")[0];
      if (!sha) throw new Error("ls-remote returned an empty sha");
      return sha;
    },
    { username, tokenInFile, sleep },
  );
}

const PUSH_OUTAGE =
  /\bdenied to [\w.-]+\[bot\]|returned error: 403\b|\bHTTP\/?[\d.]* 403\b|\b403 Forbidden\b/i;
const PUSH_REFUSAL_REASON =
  /protected branch|\bGH0\d\d\b|refusing to allow an? (?:GitHub App|OAuth App|Personal Access Token)|\bworkflows?\b.*\bpermission\b|pre-receive hook declined|push declined|Repository not found/i;

export function isPushOutage(stderr: string): boolean {
  return PUSH_OUTAGE.test(stderr) && !PUSH_REFUSAL_REASON.test(stderr);
}

export function pushOutageCause(error: unknown): CodeHostError | null {
  for (let current = error, depth = 0; current instanceof Error && depth < 4; depth++) {
    if (isCodeHostError(current) && current.code === "push_outage") return current;
    current = current.cause;
  }
  return null;
}

import { GitError, git } from "../acp";
import { isAbsolute } from "node:path";

const SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const LEASE = "--force-with-lease=";
const LOW_SPEED_LIMIT_BYTES = 1_000;
const LOW_SPEED_TIME_SECONDS = 60;

export function createRepositoryGit(input: {
  remoteUrl: string;
  token: (signal: AbortSignal) => Promise<string>;
  signal: AbortSignal;
  assert: () => Promise<void>;
  onCleanupFailure: () => void | Promise<void>;
  env?: NodeJS.ProcessEnv;
  pushBranch?: string;
  onPushRefused?: (error: Error) => void;
}) {
  const local = isAbsolute(input.remoteUrl);
  if (!local) {
    const url = new URL(input.remoteUrl);
    if (url.protocol !== "https:" || url.username || url.password)
      throw new Error("Repository reads require an HTTPS URL without credentials.");
  }
  return async (args: string[]): Promise<string> => {
    const operation = args.findIndex(
      (arg) =>
        arg === "clone" || arg === "fetch" || (input.pushBranch !== undefined && arg === "push"),
    );
    if (args[operation] === "push") {
      try {
        await validatePush(args, operation, input);
      } catch (error) {
        input.signal.throwIfAborted();
        if (error instanceof Error) input.onPushRefused?.(error);
        throw error;
      }
    } else if (operation < 0 || !args.slice(operation + 1).includes(input.remoteUrl)) {
      throw new Error("Repository reads require the bound clone or fetch destination.");
    }
    input.signal.throwIfAborted();
    await input.assert();
    input.signal.throwIfAborted();
    const token = local ? "" : await input.token(input.signal);
    input.signal.throwIfAborted();
    await input.assert();
    input.signal.throwIfAborted();
    if (!local && (!token || /\s/.test(token))) throw new Error("GitHub sign-in is required.");
    const credential = Buffer.from(`x-access-token:${token}`).toString("base64");
    const env = repositoryGitEnv(
      input.remoteUrl,
      input.env ?? process.env,
      local ? null : credential,
    );
    try {
      return await git(args, {
        env,
        signal: input.signal,
        onCleanupFailure: input.onCleanupFailure,
      });
    } catch (error) {
      if (input.signal.aborted) throw input.signal.reason;
      throw repositoryGitError(error, token, credential);
    }
  };
}

async function validatePush(
  args: string[],
  operation: number,
  input: { pushBranch?: string; remoteUrl: string; signal: AbortSignal },
): Promise<void> {
  if (operation !== 2 || args[0] !== "-C")
    throw new Error("Repository pushes must begin with -C <directory> push.");
  const target = `refs/heads/${input.pushBranch}`;
  const options = args.slice(operation + 1);
  if (options[0] === "--force" || options[0] === "-f")
    throw new Error("Repository pushes forbid plain force.");
  const lease = options[0]?.startsWith(LEASE) ? options.shift()!.slice(LEASE.length) : undefined;
  const [separator, remote, refspec, ...rest] = options;
  if (separator !== "--") throw new Error("Repository pushes require -- before the remote.");
  if (remote !== input.remoteUrl) throw new Error("Repository pushes require the bound remote.");
  if (!refspec || rest.length) throw new Error("Repository pushes require exactly one refspec.");
  if (refspec.startsWith("+")) throw new Error("Repository pushes forbid + refspecs.");
  const [head = "", destination, ...extra] = refspec.split(":");
  if (!SHA.test(head) || extra.length)
    throw new Error("Repository pushes require a full commit SHA and one destination.");
  if (destination !== target)
    throw new Error("Repository pushes must target the item's own branch.");
  const run = (command: string[]) =>
    git(command, { signal: input.signal, env: repositoryGitEnv(input.remoteUrl, {}, null) });
  await run(["check-ref-format", target]).catch(() => {
    throw new Error("Repository pushes require a valid item branch ref.");
  });
  if (lease === undefined) return;
  const [leasedRef, expected, ...extraLease] = lease.split(":");
  if (leasedRef !== target) throw new Error("A push lease must target the item's own branch.");
  if (!expected || !SHA.test(expected) || extraLease.length)
    throw new Error("A push lease requires a full expected commit SHA.");
  const ancestry = await run(["-C", args[1]!, "merge-base", "--is-ancestor", expected, head]).then(
    () => "fast-forward",
    (error: unknown) => (error instanceof GitError && error.code === 1 ? "rewrite" : "unknown"),
  );
  if (ancestry === "unknown")
    throw new Error("Repository pushes require verified commit ancestry for a lease.");
  if (ancestry === "fast-forward")
    throw new Error("A push lease is only allowed for a non-fast-forward update.");
}

function repositoryGitError(error: unknown, token: string, credential: string): Error {
  const redact = (text: string) =>
    text
      .split(token || "\0")
      .join("[redacted]")
      .split(credential)
      .join("[redacted]");
  if (error instanceof GitError)
    return new GitError(error.args.map(redact), error.code, redact(error.stderr));
  return new Error(redact(error instanceof Error ? error.message : String(error)));
}

export function repositoryGitEnv(
  remoteUrl: string,
  base: NodeJS.ProcessEnv,
  credential: string | null,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: "/usr/bin:/bin",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ALLOW_PROTOCOL: credential === null ? "file" : "https",
    GIT_CONFIG_COUNT: credential === null ? "6" : "7",
    GIT_CONFIG_KEY_0: "core.hooksPath",
    GIT_CONFIG_VALUE_0: "/dev/null",
    GIT_CONFIG_KEY_1: "credential.helper",
    GIT_CONFIG_VALUE_1: "",
    GIT_CONFIG_KEY_2: "http.followRedirects",
    GIT_CONFIG_VALUE_2: "false",
    GIT_CONFIG_KEY_3: "http.sslVerify",
    GIT_CONFIG_VALUE_3: "true",
    GIT_CONFIG_KEY_4: "http.lowSpeedLimit",
    GIT_CONFIG_VALUE_4: String(LOW_SPEED_LIMIT_BYTES),
    GIT_CONFIG_KEY_5: "http.lowSpeedTime",
    GIT_CONFIG_VALUE_5: String(LOW_SPEED_TIME_SECONDS),
  };
  for (const key of ["HOME", "TMPDIR", "LANG", "LC_ALL", "GIT_SSL_CAINFO"])
    if (base[key] !== undefined) env[key] = base[key];
  if (credential !== null) {
    env.GIT_CONFIG_KEY_6 = `http.${remoteUrl}.extraHeader`;
    env.GIT_CONFIG_VALUE_6 = `Authorization: Basic ${credential}`;
  }
  return env;
}

import { redact } from "../git";
import { GitHubHttpError } from "../host-fault";
import { defaultRecorder, type MetricsRecorder } from "../runtime";
import { limitsOf, safeFetchFailure, type FetchLike } from "./client";
import { githubCallerFor, observeGitHubCall, observeGitHubRemaining } from "./call-metrics";

type RepositoryAccessOptions = {
  owner: string;
  repo: string;
  token: string;
  app: boolean;
  signal: AbortSignal;
  fetch?: FetchLike;
  metrics?: MetricsRecorder;
};

export function checkRepositoryWriteAccess(options: RepositoryAccessOptions): Promise<boolean> {
  return checkRepositoryAccess(options, true);
}

export function checkRepositoryReadAccess(options: RepositoryAccessOptions): Promise<boolean> {
  return checkRepositoryAccess(options, false);
}

async function checkRepositoryAccess(
  options: RepositoryAccessOptions,
  write: boolean,
): Promise<boolean> {
  options.signal.throwIfAborted();
  const metrics = options.metrics ?? defaultRecorder;
  const started = performance.now();
  const call = { caller: githubCallerFor("/repos"), token: options.token };
  const failed = (error: unknown): never => {
    options.signal.throwIfAborted();
    throw safeFetchFailure(error, options.token);
  };
  const response = await (options.fetch ?? fetch)(
    `https://api.github.com/repos/${encodeURIComponent(options.owner)}/${encodeURIComponent(options.repo)}`,
    {
      headers: {
        authorization: `Bearer ${options.token}`,
        accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      signal: AbortSignal.any([options.signal, AbortSignal.timeout(5_000)]),
      redirect: "error",
    },
  ).catch((error: unknown) => {
    if (!options.signal.aborted) observeGitHubCall(metrics, call, started, null, false);
    return failed(error);
  });
  observeGitHubRemaining(metrics, response.headers, options.token);
  observeGitHubCall(
    metrics,
    call,
    started,
    response.status,
    response.status === 429 ||
      (response.status === 403 && response.headers.get("x-ratelimit-remaining") === "0"),
  );
  options.signal.throwIfAborted();
  if (response.status === 404) return false;
  if (!response.ok)
    throw new GitHubHttpError(
      {
        status: response.status,
        body: redact(options.token, await response.text().catch(failed)),
        ...limitsOf(response),
      },
      `GitHub repository access check failed (${response.status})`,
    );
  const data = (await response.json().catch(failed)) as { permissions?: { push?: boolean } };
  options.signal.throwIfAborted();
  if (options.app || !write) return true;
  if (typeof data?.permissions?.push !== "boolean")
    throw new Error("GitHub returned incomplete repository permissions");
  return data.permissions.push;
}

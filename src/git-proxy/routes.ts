import type { RepositoryAccess, RepositoryId } from "../core";
import type { Db } from "../db";
import { journalCaught } from "../journal";
import type { RunnerHelpers } from "../runner-helpers";
import { isGitReadPath, RunnerRepositoryIdSchema, type GitReadTarget } from "../runner-protocol";
import { runnerGrantToken } from "../runner-repository-access";
import { authorizeRepositoryCommand } from "../runner-repository-commands";
import type { RunnerWork } from "../runner-work";
import { createGitProxy, refuse, type GitReadStep } from "./http";
import { z } from "zod";

const idSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/);

type Options = {
  store: Db;
  work: Pick<RunnerWork, "authorizeAsync">;
  helpers: Pick<RunnerHelpers, "current">;
  host: Pick<RepositoryAccess, "gitAccess">;
  /* Why: Any Paws process can get the next request, so a repository added during a run is looked
   * up again instead of remembered.
   */
  listed?(runId: string, repository: RepositoryId): Promise<RepositoryId | null>;
  now?: () => number;
  hostAnswerMs?: number;
};

function gitReadTarget(path: string): { target: GitReadTarget; rest: string } {
  const [, , kind, id, , ...rest] = path.split("/");
  const next = () => decodeURIComponent(rest.shift() ?? "");
  const work = idSchema.parse(decodeURIComponent(id!));
  if (kind === "repository-commands")
    return { target: { kind: "repository_command", commandId: work }, rest: rest.join("/") };
  const generation = kind === "runs" ? next() : null;
  const repository = RunnerRepositoryIdSchema.parse(next());
  if (generation === null)
    return { target: { kind: "helper", commandId: work, repository }, rest: rest.join("/") };
  if (!/^[1-9]\d{0,14}$/.test(generation)) throw new Error("The run generation is invalid.");
  return {
    target: { kind: "run", runId: work, generation: Number(generation), repository },
    rest: rest.join("/"),
  };
}

// Security: A push asks for `git-receive-pack`, which matches no step.
function gitReadStep(method: string, asked: string): GitReadStep | null {
  if (method === "GET" && asked === "info/refs?service=git-upload-pack") return "refs";
  return method === "POST" && asked === "git-upload-pack" ? "objects" : null;
}

const repositoryId = (repository: { owner: string; repo: string }): RepositoryId =>
  `${repository.owner}/${repository.repo}`;

async function readableRepository(
  options: Options,
  runnerId: string,
  target: GitReadTarget,
  request: Request,
): Promise<RepositoryId | null> {
  if (target.kind === "helper") {
    const { command } = await options.helpers.current(target.commandId, runnerId);
    const allowed = [
      ...(command.repositories ?? []),
      command.summary?.repository,
      command.probe?.repository,
    ];
    return allowed.includes(target.repository) ? target.repository : null;
  }
  const token = runnerGrantToken(request);
  if (token === null) return null;
  if (target.kind === "repository_command") {
    const { commandId } = target;
    const now = (options.now ?? Date.now)();
    const command = await authorizeRepositoryCommand(
      options.store,
      { runnerId, commandId, token },
      now,
    );
    return repositoryId(command.repository);
  }
  const { runId, generation, repository } = target;
  const { command } = await options.work.authorizeAsync({ runnerId, runId, generation, token });
  if (!command.repository) return null;
  if (repositoryId(command.repository) === repository) return repository;
  return command.type === "run" ? ((await options.listed?.(runId, repository)) ?? null) : null;
}

export function createGitProxyHttp(options: Options) {
  return async (request: Request, runnerId: string): Promise<Response | null> => {
    const url = new URL(request.url);
    if (!isGitReadPath(url.pathname)) return null;
    try {
      const { target, rest } = gitReadTarget(url.pathname);
      const step = gitReadStep(request.method, `${rest}${url.search}`);
      if (!step) return refuse(403);
      const proxy = createGitProxy({
        host: options.host,
        hostAnswerMs: options.hostAnswerMs,
        authorize: (asked, from) => readableRepository(options, runnerId, asked, from),
      });
      return await proxy.read(target, step, request);
    } catch (error) {
      journalCaught(error, "git-proxy.createGitProxyHttp", null);
      return refuse(403);
    }
  };
}

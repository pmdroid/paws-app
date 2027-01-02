import type { CommitBot } from "../core";
import { journalCaught } from "../journal";
import { readBoundedJson } from "../webhook-body";
import { z } from "zod";
import { RunnerWorkFencedError, type RunnerWork } from "../runner-work";
import {
  RUNNER_HELPER_REPOSITORIES,
  RunnerRepositoryIdSchema,
  runnerRefusal,
} from "../runner-protocol";
import { runnerGrantToken } from "./grant";

export { createCodeHostReadHttp } from "./agent-read";
export { runnerGrantToken } from "./grant";

const generationSchema = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
export const RunnerAddedRepositoryRequestSchema = z.strictObject({
  generation: generationSchema,
  repository: RunnerRepositoryIdSchema,
});
export const RunnerAddedRepositorySchema = z.strictObject({
  commit: z.string().regex(/^[0-9a-f]{40}$/),
});
const idSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/);

function denied(error?: unknown) {
  return Response.json(
    { error: "Runner repository access is denied.", ...runnerRefusal(error) },
    { status: 403, headers: { "cache-control": "no-store" } },
  );
}

async function credentialRequest(request: Request) {
  if (
    request.method !== "POST" ||
    request.headers.get("content-type")?.split(";", 1)[0]?.trim() !== "application/json"
  )
    return null;
  const token = runnerGrantToken(request);
  if (token === null) return null;
  return { token, body: await readBoundedJson(request, 4096) };
}

function remember<V>(cache: Map<string, Promise<V>>, key: string, load: () => Promise<V>) {
  const cached = cache.get(key);
  if (cached) return cached;
  const pending = load();
  cache.set(key, pending);
  pending.catch((caughtError1) => {
    journalCaught(caughtError1, "runner-repository-access.remember", null);
    if (cache.get(key) === pending) cache.delete(key);
  });
  return pending;
}

// Why: Each start asks for the bot, and the host answers the same until its App changes.
export function rememberCommitBots(options: {
  installationForRepository(repository: string): Promise<string | null>;
  bot(repository: string): Promise<CommitBot>;
}) {
  const bots = new Map<string, Promise<CommitBot>>();
  return async (repository: string) => {
    const installation = await options.installationForRepository(repository);
    return remember(bots, `${installation}:${repository}`, () => options.bot(repository));
  };
}

export const REMEMBERED_RUNS = 1_000;

export function createRunnerRepositoryAccess(options: {
  work: RunnerWork;
  granted?: (runId: string, repository: string) => Promise<{ commit: string } | null>;
}) {
  const added = new Map<string, { generation: number; repositories: Set<string> }>();
  async function forgetEndedRuns() {
    for (let checked = 0; checked < 2 && added.size > REMEMBERED_RUNS; checked++) {
      const [runId, entry] = added.entries().next().value!;
      const generation = entry.generation;
      added.delete(runId);
      added.set(runId, entry);
      try {
        await options.work.currentAsync(runId, generation);
      } catch (error) {
        if (!(error instanceof RunnerWorkFencedError))
          journalCaught(error, "runner-repository-access.forgetEndedRuns", null);
        else if (added.get(runId) === entry && entry.generation === generation) added.delete(runId);
      }
    }
  }
  async function addedCommit(
    access: Parameters<RunnerWork["authorizeAsync"]>[0],
    repository: string,
  ): Promise<string | null> {
    const granted = options.granted;
    if (!granted) return null;
    const known = added.get(access.runId);
    const entry = known ?? { generation: access.generation, repositories: new Set<string>() };
    entry.generation = Math.max(entry.generation, access.generation);
    const runRepositories = entry.repositories;
    const repeated = runRepositories.has(repository);
    if (!repeated && runRepositories.size >= RUNNER_HELPER_REPOSITORIES) return null;
    runRepositories.add(repository);
    added.set(access.runId, entry);
    if (!known) await forgetEndedRuns();
    const grant = await granted(access.runId, repository).catch((error: unknown) => {
      journalCaught(error, "runner-repository-access.granted", null);
      return null;
    });
    const commit = grant?.commit;
    if (typeof commit !== "string" || !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(commit)) {
      if (!repeated) runRepositories.delete(repository);
      return null;
    }
    return commit;
  }
  async function addedRepository(
    access: Parameters<RunnerWork["authorizeAsync"]>[0],
    repository: string,
  ) {
    const parsed = RunnerAddedRepositorySchema.safeParse({
      commit: await addedCommit(access, repository),
    });
    const { command } = await options.work.authorizeAsync(access);
    if (!parsed.success || command.type !== "run") return denied();
    return Response.json(parsed.data, { headers: { "cache-control": "no-store" } });
  }
  return async (request: Request, runnerId: string): Promise<Response | null> => {
    const path = /^\/v1\/runs\/([^/]+)\/repository$/.exec(new URL(request.url).pathname);
    if (!path) return null;
    try {
      const received = await credentialRequest(request);
      if (!received) return denied();
      const { generation, repository } = RunnerAddedRepositoryRequestSchema.parse(received.body);
      const access = {
        runnerId,
        runId: idSchema.parse(decodeURIComponent(path[1]!)),
        generation,
        token: received.token,
      };
      const { command } = await options.work.authorizeAsync(access);
      if (command.type !== "run" || command.repository.id === repository) return denied();
      return await addedRepository(access, repository);
    } catch (error) {
      journalCaught(error, "runner-repository-access.createRunnerRepositoryAccess", null);
      if (error instanceof RunnerWorkFencedError)
        return Response.json(
          { error: "Runner work is fenced.", code: "fenced" },
          { status: 409, headers: { "cache-control": "no-store" } },
        );
      return denied(error);
    }
  };
}

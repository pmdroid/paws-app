import { randomUUID } from "node:crypto";
import type { RunAgentOptions } from "../acp";
import { RunnerCapacityWait } from "../core";
import {
  getWorkItemRepositorySteps,
  getWorkItemSteps,
  onlineMemberRunnersSteps,
  prioritySlotsReservedSteps,
  runnerHasCapacitySteps,
  runnerNameSteps,
  runnerSlotsHeldBetweenCommandsSteps,
  runnerTestCapacitySteps,
  runPlacementCommandSteps,
  unassignedRunnerReservationsSteps,
  type Db,
  type TestNeed,
} from "../db";
import {
  isInRunnerScope,
  type PlacementRefusal,
  type PlacementRequest,
  type RunnerPlacement,
} from "../runner-placement";
import { journal } from "../journal";
import type { RunnerInputSource, RunnerInputStore } from "../runner-inputs";
import { RUN_SECRET_MIME } from "../runner-protocol";
import { ensureStartOnRemote, ensureStoredStartOnGitHub, type GitHubCommits } from "./start-commit";

/* Invariant: The runners that have room now for the checks of a repository, the best one first, or a
 * `RunnerCapacityWait` that says why there is none. A runner that is too
 * small for a test is only taken when no other could do it either. It reserves nothing: whoever sends the command counts
 * the slots again in the transaction that takes one.
 */
export function createCheckPlacement(options: {
  store: Db;
  placement?: Pick<RunnerPlacement, "candidates">;
  now?: () => number;
}) {
  const { store, placement } = options;
  const now = options.now ?? Date.now;

  async function tooSmall(request: PlacementRequest, need: TestNeed): Promise<PlacementRefusal[]> {
    const probe = (await placement?.candidates({ ...request, skipAdmission: true })) ?? [];
    const sized = await Promise.all(
      probe.map(async ({ id }) => ({
        id,
        capacity: await store.run((q) => runnerTestCapacitySteps(q, id)),
      })),
    );
    const small = sized.filter(
      ({ capacity }) => need.cpus > capacity.cpus || need.memoryGb > capacity.memoryGb,
    );
    if (small.length === sized.length) {
      const [largest] = sized
        .map(({ capacity }) => capacity)
        .toSorted((x, y) => y.cpus - x.cpus || y.memoryGb - x.memoryGb);
      if (largest)
        journal(
          `item ${request.itemId} Closeout check ${need.checks.join(", ")} needs ${need.cpus} CPUs / ${need.memoryGb} GB but the largest runner test capacity is ${largest.cpus} CPUs / ${largest.memoryGb} GB; running the checks where they are`,
        );
      return [];
    }
    return small.map(({ id, capacity }) => ({
      runnerId: id,
      code: "other",
      detail: `test capacity ${capacity.cpus} CPUs / ${capacity.memoryGb} GB is below ${need.cpus} CPUs / ${need.memoryGb} GB`,
    }));
  }

  return async function place(
    itemId: string,
    need: TestNeed | null,
    signal: AbortSignal,
  ): Promise<string[]> {
    const { reserved, runId, last } = await store.run(function* (q) {
      const run = (yield* getWorkItemSteps(q, itemId))?.currentRunId ?? "";
      return {
        reserved: yield* unassignedRunnerReservationsSteps(q, now(), null, run),
        runId: run,
        last: (yield* runPlacementCommandSteps(q, run))?.runnerId,
      };
    });
    const refusals: PlacementRefusal[] = [];
    const request: PlacementRequest = {
      ...{ itemId, role: "implementer", purpose: "work", reserved, signal },
      ...(last ? { preferRunnerId: last } : {}),
    };
    const small = need ? await tooSmall(request, need) : [];
    const offered = placement
      ? await placement.candidates({
          ...request,
          ...(small.length ? { skipAdmission: true } : {}),
          onRejected: (refusal) => {
            if (isInRunnerScope(refusal.eligibilityReason)) refusals.push(refusal);
          },
        })
      : (await store.run((q) => onlineMemberRunnersSteps(q, now() - 60_000))).toSorted(
          (a, b) => Number(b.id === last) - Number(a.id === last),
        );
    refusals.push(...small);
    const runnerIds: string[] = [];
    for (const { id } of offered) {
      if (small.some(({ runnerId }) => runnerId === id)) continue;
      const free = await store.run(function* (q) {
        const taken =
          (reserved.get(id) ?? 0) +
          (yield* runnerSlotsHeldBetweenCommandsSteps(q, id, now(), runId)) +
          (yield* prioritySlotsReservedSteps(q, id, itemId, now()));
        return yield* runnerHasCapacitySteps(q, id, now(), "", taken);
      });
      if (free) runnerIds.push(id);
      else refusals.push({ runnerId: id, code: "no_free_capacity", detail: "no free slot" });
    }
    if (runnerIds.length > 0) return runnerIds;
    const busy = { ids: [] as string[], names: [] as string[] };
    const lines: string[] = [];
    for (const { runnerId, code, detail } of refusals) {
      const name = await store.run((q) => runnerNameSteps(q, runnerId));
      if (!name) continue;
      lines.push(`${name}: ${detail}`);
      if (code !== "no_free_capacity") continue;
      busy.ids.push(runnerId);
      busy.names.push(name);
    }
    throw new RunnerCapacityWait(busy, undefined, lines);
  };
}

/* Why: A runner fetches the commit from the repository, so a commit that only Paws has goes there first. */
export async function publishCheckedCommit(
  options: { store: Db; commits?: (repository: { owner: string; repo: string }) => GitHubCommits },
  input: {
    itemId: string;
    head: string;
    mirror: { path: string; ref: string };
    networkGit: (args: string[]) => Promise<string>;
    signal: AbortSignal;
  },
): Promise<void> {
  const { itemId, head, mirror, networkGit, signal } = input;
  const { item, repository } = await options.store.run(function* (q) {
    return {
      item: yield* getWorkItemSteps(q, itemId),
      repository: yield* getWorkItemRepositorySteps(q, itemId),
    };
  });
  const branch = item?.branchName;
  if (!repository || !branch || item.checkpoint?.baseSha === head) return;
  const refuse = async () => {
    throw new Error(`Commit ${head.slice(0, 7)} is not on ${branch}, so no runner can check it`);
  };
  const start = { branch, persistFallback: refuse, signal };
  if (options.commits)
    await ensureStoredStartOnGitHub({
      ...start,
      head,
      github: options.commits(repository),
      moveCandidate: refuse,
    });
  else
    await ensureStartOnRemote({
      ...{ ...start, networkGit, mirror: mirror.path, ref: mirror.ref },
      remoteUrl: repository.remoteUrl,
    });
}

/* Why: A command holds 65,536 characters. A longer prompt and the files of a turn travel beside it. */
export async function stageTurn(
  inputs: Pick<RunnerInputStore, "stage" | "stagePrompt"> | undefined,
  { prompt, files }: { prompt: string; files: RunnerInputSource[] },
  { commandId, runId }: { commandId: string; runId: string },
) {
  const long = prompt.length > 65_536;
  if ((long || files.length > 0) && !inputs)
    throw new Error("Remote agent input transfer is unavailable");
  return {
    prompt: long ? "Use the complete supplied conversation context." : prompt,
    ...(long ? { promptContext: await inputs!.stagePrompt(commandId, prompt, runId) } : {}),
    ...(files.length ? { inputFiles: await inputs!.stage(commandId, files, runId) } : {}),
  };
}

/* Security: The values travel sealed beside the command. The command only names the file. */
export async function stageCheckSecrets(
  inputs: Pick<RunnerInputStore, "stage"> | undefined,
  { values, targets }: NonNullable<RunAgentOptions["runSecrets"]>,
  { commandId, runId }: { commandId: string; runId: string },
) {
  if (!inputs) throw new Error("Sealed runner inputs unavailable.");
  const file = {
    path: `.paws-secrets-${randomUUID()}.json`,
    mimeType: RUN_SECRET_MIME,
    bytes: Buffer.from(JSON.stringify(values)),
  };
  const inputFiles = await inputs.stage(commandId, [file], runId);
  return { inputFiles, secrets: { fileId: 0, targets } };
}

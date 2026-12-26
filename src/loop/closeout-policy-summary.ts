import { git, mirrorPath } from "../acp";
import {
  FETCH_TIMEOUT_MS,
  policySummary,
  type GitReader,
  type PolicySummary,
} from "../closeout-spec";
import type { RepositoryBinding } from "../core";
import {
  closeoutPolicySummarySteps,
  saveCloseoutPolicySummarySteps,
  staleCloseoutPolicySteps,
  type Db,
} from "../db";
import { journalCaught } from "../journal";

/* Why: Open work can still need the stages of the last policy that Paws could read. */
function keepStages(summary: PolicySummary, old: unknown): PolicySummary {
  const stages = (old as PolicySummary | undefined)?.stages;
  return summary.ok || !stages ? summary : { ...summary, stages };
}

export async function saveMirrorPolicySummary(
  store: Db,
  workspaceId: string,
  repository: string,
  path: string,
  commit: string,
  readAt: number,
  refresh = true,
) {
  for (;;) {
    const old = await store.run((q) => closeoutPolicySummarySteps(q, workspaceId, repository));
    if (!refresh && old?.commit === commit) return;
    const base =
      old?.commit && old.commit !== commit
        ? await git(["-C", path, "merge-base", commit, old.commit]).then(
            (sha) => sha.trim(),
            () => null,
          )
        : null;
    const older = base === commit;
    const newer = base !== null && base === old?.commit;
    if (old && ((!newer && readAt <= old.readAt) || (older && !refresh))) return;
    const cached = old?.summary as PolicySummary | undefined;
    // Why: A summary saved by an older Paws doesn't name the stages.
    const complete = cached?.commit === commit && (!cached.ok || cached.stages !== undefined);
    const policy =
      older || complete ? cached : keepStages(await policySummary(path, commit), cached);
    const saved = await store.run((q) =>
      saveCloseoutPolicySummarySteps(
        q,
        {
          workspaceId,
          repository,
          commit: older ? old!.commit : commit,
          readAt: Math.max(old?.readAt ?? readAt, readAt),
          summary: policy,
        },
        old ?? null,
      ),
    );
    if (saved) return;
  }
}

async function saveGitHubPolicySummary(
  store: Db,
  workspaceId: string,
  repository: string,
  path: string,
  reader: GitReader,
  readAt: number,
  signal: AbortSignal,
) {
  const main = await reader.fetchOriginMain(path);
  if (!main.ok) throw new Error(main.stderr);
  const summary = await policySummary(path, main.commit, reader);
  for (;;) {
    signal.throwIfAborted();
    const old = await store.run((q) => closeoutPolicySummarySteps(q, workspaceId, repository));
    if (old && readAt <= old.readAt) return;
    const row = {
      workspaceId,
      repository,
      commit: main.commit,
      readAt,
      summary: keepStages(summary, old?.summary),
    };
    if (await store.run((q) => saveCloseoutPolicySummarySteps(q, row, old ?? null))) return;
  }
}

export async function refreshCloseoutPolicySummary(options: {
  store: Db;
  pawsRoot: string;
  github: (repository: RepositoryBinding, workspaceId: string, signal: AbortSignal) => GitReader;
  signal: AbortSignal;
  now: number;
  resolveRepository: (name: string) => RepositoryBinding | null;
}) {
  const { store, now } = options;
  const next = await store.run((q) => staleCloseoutPolicySteps(q, now));
  if (!next) return false;
  const { workspaceId, repository } = next;
  const signal = AbortSignal.any([options.signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)]);
  try {
    const binding = options.resolveRepository(repository);
    if (!binding) throw new Error("Invalid repository name.");
    const path = mirrorPath(options.pawsRoot, binding.owner, binding.repo);
    const reader = options.github(binding, workspaceId, signal);
    await saveGitHubPolicySummary(store, workspaceId, repository, path, reader, now, signal);
  } catch (error) {
    options.signal.throwIfAborted();
    journalCaught(error, "closeout-policy.refresh", null);
    const old = await store.run((q) => closeoutPolicySummarySteps(q, workspaceId, repository));
    await store.run((q) =>
      saveCloseoutPolicySummarySteps(q, {
        workspaceId,
        repository,
        readAt: now,
        summary: keepStages(
          { ok: false, message: "Paws could not refresh this repository's Closeout policy." },
          old?.summary,
        ),
      }),
    );
  }
  return true;
}

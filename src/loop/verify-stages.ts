import { createHash } from "node:crypto";
import type { VerifyStages } from "../closeout-spec";
import {
  acceptanceSnapshotSteps,
  fixRounds,
  getEvidence,
  getWorkItem,
  type Db,
  type WorkItemRecord,
} from "../db";
import type { StageNeed, StagePlugin, VerifyInput } from "../plugins";
import type { EvidenceSink } from "./artifacts";
import { worktreeBranch } from "./sources";
import { installStage, type StageHost } from "./stage-context";

type Attempt = Omit<VerifyInput, "config">;

export type VerifyRegistration = {
  plugin: StagePlugin<StageNeed>;
  displayName?: string;
  approvedScenarioDigest?(itemId: string): Promise<string>;
  capabilities?(input: Attempt, checkId: string): Pick<StageHost, "candidate" | "isolatedVerifier">;
};

type Verification = Pick<StageHost, "assertCurrent" | "reportProgress"> & {
  pipeline?: VerifyStages["pipeline"];
  signal?: AbortSignal;
  store: Db;
  evidence?: EvidenceSink;
  item: WorkItemRecord;
  repository?: string;
  base: string;
  head: string;
};

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function closeoutStages(
  registrations: readonly VerifyRegistration[],
  host: Verification,
): VerifyStages {
  const signal = host.signal ?? new AbortController().signal;
  return {
    pipeline: host.pipeline,
    async resolve(stageId, config) {
      const matches = registrations.filter((entry) => entry.plugin.definition.name === stageId);
      const entry = matches[0];
      if (matches.length !== 1 || !entry || entry.plugin.phase !== "verify")
        throw new Error("Expected one registered verify stage");
      const invoke = installStage(entry.plugin, config);
      const repository = host.repository;
      if (!repository) throw new Error("Missing verifier repository");
      signal.throwIfAborted();
      await host.assertCurrent();
      const item = await getWorkItem(host.store, host.item.id);
      if (
        !item ||
        item.cancelRequested ||
        !item.currentRunId ||
        item.currentRunId !== host.item.currentRunId
      )
        throw new Error("Obsolete verification run");
      const attemptId = item.currentRunId;
      const branch = item.branchName || worktreeBranch(item);
      const brief = item.brief?.issue ?? {
        source: item.issue?.provider ?? null,
        issueId: item.issue?.externalId ?? item.id,
        identifier: item.issue?.key ?? item.key,
        title: item.title,
        description: null,
        acceptanceCriteria: null,
      };
      const scenarioDigest = entry.approvedScenarioDigest
        ? await entry.approvedScenarioDigest(item.id)
        : ((await host.store.run((q) => acceptanceSnapshotSteps(q, item.id)))?.hash ??
          digest(brief.acceptanceCriteria));
      if (!scenarioDigest.trim()) throw new Error("Missing approved scenario digest");
      return {
        displayName: entry.displayName ?? stageId,
        implementationVersion: entry.plugin.definition.implementationVersion,
        inputDigests: {
          scenario: scenarioDigest,
          brief: digest([
            brief.source,
            brief.issueId,
            brief.identifier,
            brief.title,
            brief.description,
            brief.acceptanceCriteria,
          ]),
          target: digest([item.id, repository, branch]),
        },
        async run(candidate) {
          if (candidate.base !== host.base || candidate.head !== host.head)
            throw new Error("Obsolete verifier candidate");
          // Security: Evidence belongs to the work item and active run, never to the policy check ID.
          const input: Attempt = {
            itemId: item.id,
            brief,
            branch,
            repository,
            attemptId,
            base: candidate.base,
            head: candidate.head,
            policyDigest: candidate.policyDigest,
            scenarioDigest,
            round: 1 + (await fixRounds(host.store, item.id)),
          };
          const sink = host.evidence;
          const verdict = await invoke(input, {
            evidence: sink && {
              async save(draft) {
                const { id } = await sink.save({ ...draft, checkId: candidate.itemId });
                const saved = await getEvidence(host.store, id);
                if (
                  !saved ||
                  saved.itemId !== item.id ||
                  saved.checkId !== candidate.itemId ||
                  saved.runId !== attemptId ||
                  saved.headCommit !== candidate.head
                )
                  throw new Error("Verifier evidence was not stored for this check");
                return saved;
              },
            },
            ...entry.capabilities?.(input, candidate.itemId),
            signal,
            assertCurrent: host.assertCurrent,
            reportProgress: host.reportProgress,
          });
          return verdict.kind === "needs_input"
            ? { kind: "blocked", reason: "Verifier needs input" }
            : verdict;
        },
      };
    },
  };
}

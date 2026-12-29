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
import {
  checksStage,
  type JsonValue,
  missingStageNeeds,
  reviewStage,
  type StageNeed,
  type StagePlugin,
  type VerifyInput,
} from "../plugins";
import type { EvidenceSink } from "./artifacts";
import { worktreeBranch } from "./sources";
import { installStage, type StageHost } from "./stage-context";
import { stageReviewApprovedSteps } from "./stage-review";
import { StageToolBlocked } from "./stage-tool";

type Attempt = Omit<VerifyInput, "config">;

export type VerifyRegistration = {
  plugin: StagePlugin<StageNeed>;
  displayName?: string;
  approvedScenarioDigest?(itemId: string): Promise<string>;
  capabilities?(
    input: Attempt,
    checkId: string,
  ): Pick<StageHost, "candidate" | "isolatedVerifier" | "tools" | "pages">;
};

export const BUILTIN_VERIFY_STAGES: readonly VerifyRegistration[] = [
  { plugin: checksStage },
  { plugin: reviewStage },
];

/* Invariant: One stage has one name, so a check can't run another plugin's code. */
export function verifyRegistrations(
  ...groups: readonly (readonly VerifyRegistration[])[]
): VerifyRegistration[] {
  const all = groups.flat();
  const names = new Set<string>();
  for (const { plugin } of all) {
    const { name } = plugin.definition;
    if (names.has(name)) throw new Error(`Two verify stages are named ${name}`);
    names.add(name);
  }
  return all;
}

type Verification = Pick<StageHost, "assertCurrent" | "reportProgress"> & {
  tools?: StageHost["tools"];
  pages?(config: JsonValue): StageHost["pages"];
  pageBlocked?: string;
  /* Why: The reason that a stage isn't registered, as the end of a sentence about its plugin. */
  missing?(stageId: string): Promise<string>;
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

const holdText = (checkId: string, stageId: string, reason: string) =>
  `${checkId} needs the ${stageId} plugin, ${reason}`;

/* Why: What a repository's page says of a plugin check before any work runs it. What the work itself must bring,
   such as a browser, shows only on that work. */
export async function verifyStageInfo(
  registrations: readonly VerifyRegistration[],
  check: { id: string; stage: { id: string; config: JsonValue } },
  missing: (stageId: string) => Promise<string>,
): Promise<{ label: string; hold?: string }> {
  const { id, config } = check.stage;
  const entry = registrations.find(({ plugin }) => plugin.definition.name === id);
  if (entry?.plugin.phase !== "verify")
    return { label: id, hold: holdText(check.id, id, await missing(id)) };
  const label = entry.displayName ?? id;
  return installed(entry.plugin, config)
    ? { label }
    : { label, hold: holdText(check.id, id, BAD_SETTINGS) };
}

const BAD_SETTINGS = "which doesn't accept this check's settings. Correct them on main.";

function installed(plugin: VerifyRegistration["plugin"], config: JsonValue) {
  try {
    return installStage(plugin, config);
  } catch {
    return undefined;
  }
}

export function closeoutStages(
  registrations: readonly VerifyRegistration[],
  host: Verification,
): VerifyStages {
  const signal = host.signal ?? new AbortController().signal;
  return {
    async resolve(stageId, config, checkId) {
      const hold = (reason: string) => ({ hold: holdText(checkId, stageId, reason) });
      const entry = registrations.find(({ plugin }) => plugin.definition.name === stageId);
      if (!entry || entry.plugin.phase !== "verify")
        return hold((await host.missing?.(stageId)) ?? "which isn't installed.");
      const { needs } = entry.plugin.definition;
      if (!entry.capabilities && needs.includes("visitPages") && host.pageBlocked)
        return hold(host.pageBlocked);
      const lacking = entry.capabilities
        ? []
        : missingStageNeeds(needs).filter(
            (need) =>
              !(need === "runTool" && host.tools) &&
              !((need === "visitPages" || need === "launchTrustedCandidate") && host.pages),
          );
      if (lacking.length)
        return hold(`which needs ${lacking.join(" and ")}. Paws can't give a check that yet.`);
      if (needs.includes("storeEvidence") && !host.evidence)
        return hold("which saves evidence. Paws can't store that without a public address.");
      const invoke = installed(entry.plugin, config);
      if (!invoke) return hold(BAD_SETTINGS);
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
        async reviewed(head, evidence) {
          await host.assertCurrent();
          if (head !== host.head) return false;
          return host.store.run((q) =>
            stageReviewApprovedSteps(q, item.id, checkId, head, evidence),
          );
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
            ...(host.tools ? { tools: host.tools } : {}),
            ...(host.pages && needs.includes("visitPages") ? { pages: host.pages(config) } : {}),
            ...entry.capabilities?.(input, candidate.itemId),
            signal,
            assertCurrent: host.assertCurrent,
            reportProgress: host.reportProgress,
          }).catch((error: unknown) => {
            if (error instanceof StageToolBlocked)
              return { kind: "blocked" as const, reason: error.message };
            throw error;
          });
          return verdict.kind === "needs_input"
            ? { kind: "blocked", reason: "Verifier needs input" }
            : verdict;
        },
      };
    },
  };
}

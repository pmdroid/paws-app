import { createHash } from "node:crypto";
import {
  approvalFiles,
  ApprovalRefused,
  checkedVerdict,
  titleLine,
  type AcceptedEvidence,
  type VerifyStages,
} from "../closeout-spec";
import {
  acceptanceSnapshotSteps,
  fixRounds,
  getEvidence,
  getWorkItemSteps,
  itemWorkRunSteps,
  keepVerifyReceiptSteps,
  keptEvidence,
  listEvidence,
  previewIdentitySteps,
  verifyReceiptSteps,
  type Db,
  type StoredEvidence,
  type WorkItemRecord,
} from "../db";
import { CloseoutWaiting, systemClock, type ApprovalItem } from "../core";
import { mediaKind } from "../evidence";
import { journalCaught } from "../journal";
import {
  type AgentEvidence,
  checksStage,
  type CheckExtension,
  type EvidenceDraft,
  type JsonValue,
  missingStageNeeds,
  PluginProcessEnded,
  reviewStage,
  type StageNeed,
  type StagePlugin,
  type VerifyInput,
} from "../plugins";
import type { EvidenceSink } from "./artifacts";
import { checkStage } from "./check-extension";
import { worktreeBranch } from "./sources";
import { installStage, type StageHost } from "./stage-context";
import { approvalGivenSteps } from "./stage-review";
import { StageToolBlocked } from "./stage-tool";

type Attempt = Omit<VerifyInput, "config">;

export type VerifyRegistration = {
  plugin: StagePlugin<StageNeed> | CheckExtension;
  displayName?: string;
  /* Why: The checksum of the installed code, so a result of one build is never reused for another. */
  build?: string;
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

/* Why: Each is the end of a sentence about a stage's plugin: why it isn't registered, or why this workspace doesn't let it run. */
export type StageReasons = {
  missing(stageId: string): Promise<string>;
  off?(stageId: string): Promise<string | null | undefined>;
};

export type CheckIdentity = { id: string; binding: string; policyDigest: string };

type Verification = Partial<StageReasons> &
  Pick<StageHost, "assertCurrent" | "reportProgress"> & {
    tools?(check: CheckIdentity): NonNullable<StageHost["tools"]> & {
      drop(reason: string): Promise<void>;
    };
    pages?(config: JsonValue, check: CheckIdentity): NonNullable<StageHost["pages"]>;
    pageBlocked?: string;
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

export const holdText = (checkId: string, stageId: string, reason: string) =>
  `${checkId} needs the ${stageId} plugin, ${reason}`;

/* Why: What a repository's page says of a plugin check before any work runs it. What the work itself must bring,
   such as a browser, shows only on that work. */
export async function verifyStageInfo(
  registrations: readonly VerifyRegistration[],
  check: { id: string; stage: { id: string; config: JsonValue } },
  why: StageReasons,
): Promise<{ label: string; hold?: string }> {
  const { id, config } = check.stage;
  const entry = registrations.find(({ plugin }) => plugin.definition.name === id);
  if (!entry || checkStage(entry.plugin).phase !== "verify")
    return { label: id, hold: holdText(check.id, id, await why.missing(id)) };
  const label = entry.displayName ?? id;
  const off = await why.off?.(id);
  if (off) return { label, hold: holdText(check.id, id, off) };
  return installed(entry.plugin, config)
    ? { label }
    : { label, hold: holdText(check.id, id, BAD_SETTINGS) };
}

export const STAGE_OFF =
  "which is turned off for this workspace. An admin can turn it on under Workspace › Plugins.";

const BAD_SETTINGS = "which doesn't accept this check's settings. Correct them on main.";

function installed(plugin: VerifyRegistration["plugin"], config: JsonValue) {
  try {
    return installStage(plugin, config);
  } catch {
    return undefined;
  }
}

/* Invariant: Closeout decides which files count at this commit. Here they only get their name, type and hash. */
async function agentEvidence(
  store: Db,
  itemId: string,
  head: string,
  accepted: AcceptedEvidence,
): Promise<AgentEvidence> {
  if (accepted.state !== "ready") return accepted;
  const rows = await Promise.all(accepted.ids.map((id) => keptEvidence(store, id)));
  const files = rows.flatMap((row) => (row?.itemId === itemId ? [row] : []));
  if (files.length !== accepted.ids.length)
    return { state: "unavailable", reason: "Paws no longer has one of the files" };
  if (files.some((row) => row.headCommit !== head))
    return { state: "unavailable", reason: "one of the files is from another commit" };
  return {
    state: "ready",
    files: files
      .toSorted((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1))
      .map(({ id, sha256, displayName, mediaType }) => ({
        ...{ id, sha256, mediaType },
        name: displayName,
      })),
  };
}

async function itemsFor(
  store: Db,
  refs: readonly { id: string; sha256: string }[],
): Promise<ApprovalItem[]> {
  const items: ApprovalItem[] = [];
  for (const { id, sha256 } of new Map(refs.map((ref) => [ref.id, ref])).values()) {
    const row = await keptEvidence(store, id);
    if (!row) throw new ApprovalRefused("one of its files is gone");
    const kind = mediaKind(row.mediaType);
    const title = titleLine(row.displayName) || id;
    items.push(
      kind === "report"
        ? { kind: "text", title, text: "This report is under Evidence." }
        : { kind, title, file: { id, sha256 } },
    );
  }
  return items;
}

/* Security: The browser draws an image and plays a video, so a file must be what the check says it is. */
async function checkMedia(store: Db, show: readonly ApprovalItem[]) {
  for (const entry of show) {
    const media = entry.kind === "video" ? "video/" : "image/";
    for (const { id } of approvalFiles([entry]))
      if (!(await keptEvidence(store, id))?.mediaType.startsWith(media))
        throw new ApprovalRefused(
          `"${entry.title}" isn't ${entry.kind === "video" ? "a video" : "a picture"}`,
        );
  }
}

/* Why: A check that waited for a command starts over and saves its files again. */
async function savedBefore(
  { store, item }: Pick<Verification, "store" | "item">,
  { itemId: checkId, head }: Pick<Attempt, "head"> & { itemId: string },
  { displayName, source }: EvidenceDraft,
): Promise<StoredEvidence | undefined> {
  const same = (await listEvidence(store, item.id)).filter(
    (row) =>
      row.checkId === checkId &&
      row.headCommit === head &&
      row.displayName === displayName &&
      row.sizeBytes === source.size,
  );
  if (!same.length) return;
  const sha256 = createHash("sha256")
    .update(Buffer.from(await source.arrayBuffer()))
    .digest("hex");
  return same.findLast((row) => row.sha256 === sha256);
}

export function closeoutStages(
  registrations: readonly VerifyRegistration[],
  host: Verification,
): VerifyStages {
  const signal = host.signal ?? new AbortController().signal;
  return {
    receipts: {
      read: (binding) => host.store.run((q) => verifyReceiptSteps(q, host.item.id, binding)),
      async keep(binding, receipt) {
        await host.assertCurrent();
        await host.store.run((q) =>
          keepVerifyReceiptSteps(q, host.item.id, binding, receipt, systemClock.now()),
        );
      },
    },
    async resolve(stageId, config, checkId) {
      const hold = (reason: string) => ({ hold: holdText(checkId, stageId, reason) });
      const entry = registrations.find(({ plugin }) => plugin.definition.name === stageId);
      const stage = entry && checkStage(entry.plugin);
      if (!entry || stage?.phase !== "verify")
        return hold((await host.missing?.(stageId)) ?? "which isn't installed.");
      const off = await host.off?.(stageId);
      if (off) return hold(off);
      const { needs } = stage.definition;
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
      if (signal.aborted) return hold("which can't run because this work was stopped.");
      await host.assertCurrent();
      const attemptId = host.item.currentRunId;
      const item = await host.store.run(function* (q) {
        const row = yield* getWorkItemSteps(q, host.item.id);
        return row && (yield* itemWorkRunSteps(q, row)) === attemptId ? row : null;
      });
      if (!item || item.cancelRequested || !attemptId) throw new Error("Obsolete verification run");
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
          ...(entry.build ? { build: entry.build } : {}),
        },
        ...(needs.includes("readAgentEvidence") ? { readsEvidence: true } : {}),
        ...(needs.includes("readChanges") ? { readsChanges: true } : {}),
        ...(needs.includes("readReviews") ? { readsReviews: true } : {}),
        async approved(head, asked, changes) {
          await host.assertCurrent();
          if (head !== host.head) return false;
          return host.store.run((q) =>
            approvalGivenSteps(q, item.id, checkId, head, { digest: asked, changes }),
          );
        },
        preview: () => host.store.run((q) => previewIdentitySteps(q, item.id)),
        describe: (refs) => itemsFor(host.store, refs),
        async run(candidate, accepted, facts) {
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
          const identity: CheckIdentity = {
            id: candidate.itemId,
            binding: candidate.binding,
            policyDigest: candidate.policyDigest,
          };
          const tools = host.tools?.(identity);
          const pages = needs.includes("visitPages") ? host.pages?.(config, identity) : undefined;
          let waiting: CloseoutWaiting | undefined;
          const noted = async <T>(ask: () => Promise<T>): Promise<T> => {
            if (waiting) throw waiting;
            try {
              return await ask();
            } catch (error) {
              if (error instanceof CloseoutWaiting) waiting = error;
              throw error;
            }
          };
          const sink = host.evidence;
          const ran = invoke(input, {
            evidence: sink && {
              async save(draft) {
                const before = await savedBefore(host, candidate, draft);
                if (before) return before;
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
            ...(tools
              ? { tools: { run: (tool, request) => noted(() => tools.run(tool, request)) } }
              : {}),
            ...(pages
              ? { pages: { ...pages, visit: (visit) => noted(() => pages.visit(visit)) } }
              : {}),
            ...entry.capabilities?.(input, candidate.itemId),
            signal,
            checkId: candidate.itemId,
            assertCurrent: host.assertCurrent,
            reportProgress: host.reportProgress,
            agentEvidence: (id) => agentEvidence(host.store, item.id, candidate.head, accepted(id)),
            // Security: The content of the files stays in Closeout. The plugin gets their names.
            changes: async () =>
              (await facts.changes()).map(({ path, change }) => ({ path, change })),
            reviews: async () =>
              facts
                .reviews()
                .map(({ severities, ...review }) => ({ ...review, findings: severities })),
          }).catch((error: unknown) => {
            if (waiting) throw waiting;
            if (error instanceof ApprovalRefused) throw error;
            if (error instanceof StageToolBlocked)
              return { kind: "blocked" as const, reason: error.message };
            if (error instanceof PluginProcessEnded)
              return {
                kind: "blocked" as const,
                reason: `${candidate.itemId} didn't finish. ${error.message}`,
              };
            journalCaught(error, "closeoutStages.run", item.id);
            const how = signal.aborted
              ? "was stopped before it finished"
              : "failed before it finished";
            return { kind: "blocked" as const, reason: `${candidate.itemId} ${how}.` };
          });
          const finished = async () => {
            const verdict = await ran;
            // Invariant: Whatever the plugin made of it, a check that waits for a command has no result yet.
            if (waiting) throw waiting;
            if (verdict.kind === "needs_input")
              return { kind: "blocked" as const, reason: "Verifier needs input" };
            if (verdict.kind !== "needs_approval") return checkedVerdict(verdict);
            const show = [...verdict.show];
            await checkMedia(host.store, show);
            return checkedVerdict({ ...verdict, show });
          };
          // Why: The answers were no use, so the next try has to ask again. A stop leaves them for whoever goes on.
          const askAgain = async () => {
            if (!tools || signal.aborted) return;
            await host.assertCurrent().then(
              () => tools.drop("The check could not use this result."),
              (error: unknown) => journalCaught(error, "closeoutStages.drop", item.id),
            );
          };
          const result = await finished().catch(async (error: unknown) => {
            if (!waiting) await askAgain();
            throw error;
          });
          if (result.kind === "blocked") await askAgain();
          return result;
        },
      };
    },
  };
}

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { journalCaught } from "../journal";
import {
  APPROVAL_LIMITS,
  approvalDigest,
  approvalFiles,
  changesDigest,
  ApprovalRefused,
  parseApproval,
} from "./approval";
import { CARRIED_PREFIX, countedEvidence } from "./evaluate/evaluate";
import { canonicalJson, sha256Text } from "./policy/canonical";
import { parseFindings } from "./review/findings";
import type {
  Approval,
  ApprovalItem,
  ChangedContent,
  DecisionDocument,
  DecisionItem,
  EvidenceRecord,
  Finding,
  PublishedEvidence,
  ResolvedPolicy,
  ResolvedVerify,
  ReviewRecord,
  Severity,
} from "./types";

export const VERIFY_INPUTS_CHANGED = "Verifier inputs changed during Closeout";

type Ref = { id: string; sha256: string };
type StageVerdict =
  | { kind: "pass"; evidence: readonly Ref[] }
  | ({ kind: "needs_approval" } & Approval)
  | { kind: "send_back"; findings: readonly Finding[]; evidence: readonly Ref[] }
  | { kind: "blocked"; reason: string }
  | { kind: "fail"; code: string };

/* Invariant: What Closeout itself accepted at this head, never what the plugin or the agent says about it. */
export type AcceptedEvidence =
  | { state: "skipped" }
  | { state: "unavailable"; reason: string }
  | { state: "ready"; ids: readonly string[] };

export type ChangedFile = ChangedContent & { change: "added" | "changed" | "removed" };

/* Invariant: `severities` holds every finding on the list, also those that don't block. Null means that there is no list to read, which never means that nothing was found. */
export type ReviewOutcomeRow = {
  id: string;
  state: "passed" | "skipped" | "not_passed";
  carried: boolean;
  severities: readonly Severity[] | null;
};

/* Security: What the check may know about this commit besides evidence: its own matched files, and the reviews that it runs after. */
type CommitFacts = {
  changes(): Promise<readonly ChangedFile[]>;
  reviews(): readonly ReviewOutcomeRow[];
};

export type VerifySources = {
  changes(item: ResolvedVerify): Promise<readonly ChangedFile[]>;
  records: readonly EvidenceRecord[];
};

type Stage = {
  displayName: string;
  implementationVersion: string;
  inputDigests: Readonly<Record<string, string>>;
  /* Why: Its result depends on the agent's own files, so other files need a new run. */
  readsEvidence?: boolean;
  readsReviews?: boolean;
  /* Why: Its approval also counts for a later commit whose matched files have the same content. */
  readsChanges?: boolean;
  approved?(head: string, digest: string, changes?: string): Promise<boolean>;
  /* Invariant: Stays the same when the preview only stops, and changes with another run or address. */
  preview?(): Promise<string | null>;
  describe?(evidence: readonly Ref[]): Promise<ApprovalItem[]>;
  run(
    candidate: {
      base: string;
      head: string;
      policyDigest: string;
      itemId: string;
      binding: string;
    },
    accepted: (checkId: string) => AcceptedEvidence,
    facts: CommitFacts,
  ): Promise<StageVerdict>;
};

export interface VerifyStages {
  /* Invariant: `hold` says why the stage can't run. The check then blocks, and is never skipped. */
  resolve(
    stageId: string,
    config: ResolvedVerify["config"],
    checkId: string,
  ): Promise<Stage | { hold: string }>;
}

type Identity = { task: string; itemId: string; base: string; head: string; policyDigest: string };

function binding(
  identity: Identity,
  item: ResolvedVerify,
  stage: Stage,
  accepted: (checkId: string) => AcceptedEvidence,
  facts: CommitFacts,
) {
  if (
    !stage.implementationVersion.trim() ||
    !stage.inputDigests.scenario?.trim() ||
    !stage.displayName.trim()
  )
    throw new Error("Incomplete verifier identity");
  return canonicalJson({
    ...identity,
    stageId: item.stageId,
    implementationVersion: stage.implementationVersion,
    configDigest: sha256Text(canonicalJson(item.config)),
    inputDigests: stage.inputDigests,
    ...(stage.readsEvidence
      ? { evidence: (item.after ?? []).map((id) => [id, accepted(id)]) }
      : {}),
    ...(stage.readsReviews ? { reviews: facts.reviews() } : {}),
  });
}

function validate(verdict: StageVerdict): StageVerdict {
  switch (verdict.kind) {
    case "blocked":
      if (verdict.reason.trim()) return { kind: "blocked", reason: verdict.reason };
      break;
    case "fail":
      if (verdict.code.trim()) return { kind: "fail", code: verdict.code };
      break;
    case "needs_approval":
      return { kind: "needs_approval", ...parseApproval(verdict) };
    case "pass":
    case "send_back": {
      const evidence = verdict.evidence.map(({ id, sha256 }) => {
        if (!id.trim() || !/^(sha256:)?[0-9a-f]{64}$/i.test(sha256))
          throw new Error("Invalid stage evidence");
        return { id, sha256 };
      });
      if (verdict.kind === "pass") return { kind: "pass", evidence };
      const parsed = parseFindings(JSON.stringify(verdict.findings));
      if (parsed.ok && parsed.findings.length)
        return { kind: "send_back", findings: parsed.findings, evidence };
    }
  }
  throw new Error("Invalid verifier result");
}

async function readReceipt(file: string, key: string): Promise<StageVerdict | undefined> {
  try {
    const record = JSON.parse(await readFile(file, "utf8"));
    if (record.key !== key) return;
    return validate(record.verdict);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
}

/* Security: A check reads only evidence that it runs after, so a result never rests on files that arrive later. */
function acceptedEvidence(
  decision: DecisionDocument,
  policy: ResolvedPolicy,
  after: readonly string[],
  published: readonly PublishedEvidence[],
) {
  return (checkId: string): AcceptedEvidence => {
    const notRead = (reason: string): AcceptedEvidence => ({ state: "unavailable", reason });
    const item = policy.items.find((entry) => entry.id === checkId);
    if (!after.includes(checkId)) return notRead(`${checkId} isn't listed under after`);
    if (item?.kind !== "evidence" || "supported" in item)
      return notRead(`${checkId} isn't an evidence check`);
    const row = decision.items.find((entry) => entry.id === checkId);
    if (row?.state === "skipped" && row.message !== "setup failed") return { state: "skipped" };
    if (row?.state !== "passed")
      return notRead(row?.message ?? `${checkId} has no result for this commit`);
    const files = countedEvidence(item, published);
    if (files.some(({ id }) => id === undefined))
      return notRead(`Paws can't read a file of ${checkId}`);
    return { state: "ready", ids: files.map(({ id }) => id!) };
  };
}

function reviewResults(
  decision: DecisionDocument,
  policy: ResolvedPolicy,
  after: readonly string[],
  records: readonly EvidenceRecord[],
): ReviewOutcomeRow[] {
  const reviews = policy.items.filter(
    (item) => item.kind === "review" && item.gate === decision.gate && after.includes(item.id),
  );
  return reviews.map(({ id }) => {
    const row = decision.items.find((entry) => entry.id === id && entry.kind === "review");
    const record = records.find(
      (entry): entry is ReviewRecord =>
        entry.recordType === "review" &&
        entry.itemId === id &&
        entry.base === decision.base &&
        entry.head === decision.head &&
        entry.policyDigest === policy.digest &&
        entry.attempt === row?.attempt,
    );
    return {
      id,
      state: row?.state === "passed" || row?.state === "skipped" ? row.state : "not_passed",
      carried: record?.carried !== undefined || row?.message.startsWith(CARRIED_PREFIX) === true,
      severities: record ? record.findings.map((finding) => finding.severity) : null,
    };
  });
}

const ALWAYS_QUESTION = "The check passed. Is the result right?";

/* Why: The repository wants a person to decide every time, also when the check itself has nothing to ask. */
async function askAnyway(evidence: readonly Ref[], stage: Stage): Promise<Approval> {
  const shown = evidence.length ? ((await stage.describe?.(evidence)) ?? []) : [];
  const fits = shown.length > APPROVAL_LIMITS.items ? APPROVAL_LIMITS.items - 1 : shown.length;
  const left = shown.length - fits;
  return parseApproval({
    question: ALWAYS_QUESTION,
    show: [
      ...shown.slice(0, fits),
      ...(left
        ? [{ kind: "text", title: "More files", text: `${left} more are under Evidence.` }]
        : []),
      ...(shown.length
        ? []
        : [
            {
              kind: "text",
              title: "Result",
              text: `${stage.displayName} passed and has nothing to show.`,
            },
          ]),
    ],
  });
}

export async function verifyItems(
  decision: DecisionDocument,
  policy: ResolvedPolicy,
  registry: VerifyStages | undefined,
  root: string | undefined,
  execute?: string,
  published: readonly PublishedEvidence[] = [],
  sources?: VerifySources,
): Promise<void> {
  if (!registry || !root || policy.source === "none" || !decision.candidate.task) return;
  const task = decision.candidate.task;
  // Invariant: Re-read the binding after the verifier finishes, and again with the final decision. A scenario can change while a check runs.
  const checks: (() => Promise<void>)[] = [];
  const resolve = (item: ResolvedVerify) =>
    registry.resolve(item.stageId, structuredClone(item.config), item.id);
  for (const item of policy.items) {
    if (item.kind !== "verify" || "supported" in item) continue;
    if (execute !== undefined && item.id !== execute) continue;
    const row = decision.items.find((entry) => entry.id === item.id && entry.kind === "verify");
    if (!row || row.state !== "unsupported") continue;
    const { base, head } = decision;
    const identity = { task, base, head, policyDigest: policy.digest, itemId: item.id };
    try {
      const stage = await resolve(item);
      if ("hold" in stage) {
        row.message = stage.hold;
        continue;
      }
      const accepted = acceptedEvidence(decision, policy, item.after ?? [], published);
      let changed: Promise<readonly ChangedFile[]> | undefined;
      const facts: CommitFacts = {
        changes() {
          if (!sources) throw new Error("The changed files of this commit can't be read here");
          return (changed ??= sources.changes(item));
        },
        reviews: () => reviewResults(decision, policy, item.after ?? [], sources?.records ?? []),
      };
      const key = binding(identity, item, stage, accepted, facts);
      const folder = join(root, "verify");
      const bound = sha256Text(key);
      const file = join(folder, bound + ".json");
      const saved = await readReceipt(file, key);
      const result =
        saved ??
        (execute !== undefined
          ? validate(
              await stage.run(
                { base, head, itemId: item.id, policyDigest: policy.digest, binding: bound },
                accepted,
                facts,
              ),
            )
          : undefined);
      const info = {
        displayName: stage.displayName,
        stageId: item.stageId,
        findings: [],
        evidence: [],
      };
      row.stage = info;
      if (!result) {
        row.state = "missing";
        row.message = "No verification for these inputs";
        continue;
      }
      if (result.kind === "blocked") {
        row.state = "invalid";
        row.message = result.reason.slice(0, 4000);
        continue;
      }
      checks.push(async () => {
        try {
          const now = await resolve(item);
          if ("hold" in now) {
            row.state = "unsupported";
            row.message = now.hold;
            return;
          }
          if (binding(identity, item, now, accepted, facts) !== key) {
            row.state = "stale";
            row.message = VERIFY_INPUTS_CHANGED;
            return;
          }
          if (!saved) {
            await mkdir(folder, { recursive: true, mode: 0o700 });
            const tmp = file + "." + randomUUID();
            await writeFile(tmp, JSON.stringify({ key, verdict: result }), {
              mode: 0o600,
              flag: "wx",
            });
            await rename(tmp, file);
          }
          const approval =
            result.kind === "needs_approval"
              ? { question: result.question, show: result.show, draw: result.draw }
              : result.kind === "pass" && item.approval === "always"
                ? await askAnyway(result.evidence, now)
                : undefined;
          if (approval) {
            const { question, show, draw } = approval;
            const preview = show.some((entry) => entry.kind === "preview")
              ? ((await now.preview?.()) ?? null)
              : null;
            const digest = approvalDigest(
              key,
              { question, show, ...(draw ? { draw } : {}) },
              preview,
            );
            // Invariant: Only what the check itself asked. A repository that always wants a person gets one for every commit.
            const files =
              now.readsChanges && result.kind === "needs_approval"
                ? (await facts.changes()).map(({ path, content }) => ({ path, content }))
                : [];
            const { implementationVersion, inputDigests } = now;
            const { stageId, config } = item;
            const lasting = changesDigest(
              {
                task,
                id: item.id,
                stageId,
                config,
                implementationVersion,
                build: inputDigests.build ?? null,
              },
              approval,
              files,
            );
            const approved = (await now.approved?.(head, digest, lasting)) === true;
            row.state = approved ? "passed" : "missing";
            row.message = approved ? "Approved in Paws" : question;
            row.stage = {
              ...info,
              evidence: approvalFiles(show),
              approval: {
                question,
                show,
                ...(draw ? { draw } : {}),
                digest,
                ...(lasting ? { changes: { digest: lasting, files } } : {}),
              },
              ...(approved ? {} : { visualReview: true }),
            };
            return;
          }
          row.state = result.kind === "pass" ? "passed" : "failed";
          row.message =
            result.kind === "pass"
              ? "Verification passed"
              : result.kind === "fail"
                ? result.code.slice(0, 4000)
                : "Verifier requested changes";
          row.stage = {
            ...info,
            findings: result.kind === "send_back" ? [...result.findings] : [],
            evidence: "evidence" in result ? [...result.evidence] : [],
          };
        } catch (error) {
          unavailable(row, error, task);
        }
      });
    } catch (error) {
      unavailable(row, error, task);
    }
  }
  for (const check of checks) await check();
}

function unavailable(row: DecisionItem, error: unknown, task: string) {
  journalCaught(error, "verifyItems", task);
  row.state = "invalid";
  if (error instanceof ApprovalRefused) {
    row.message = `${row.id} can't ask a person, because ${error.message}.`;
    return;
  }
  row.message = `${row.id} could not run, or its answer is not one that Paws can use.`;
}

import type { DecisionItem } from "../closeout-spec";
import type { CheckEntry, CheckRecord } from "../core";
import { profileNotes } from "./summary";
import type { GateResult } from "./types";

export type { CheckRecord } from "../core";

type Results = Pick<GateResult, "bypasses" | "rulecheck">;

export function buildCheckRecord(
  result: Results & Pick<GateResult, "outcome" | "base" | "head" | "decision" | "error">,
  message: string | undefined = result.decision?.message ?? result.error,
): CheckRecord {
  const record: CheckRecord = {
    commit: result.head,
    base: result.base,
    result: result.outcome,
    message,
    notes: profileNotes(result.decision),
    checks: (result.decision?.items ?? []).map((item) => entry(item, result)),
  };
  return JSON.parse(
    JSON.stringify(record, (_, value) => (typeof value === "string" ? storable(value) : value)),
  );
}

function entry(item: DecisionItem, result: Results): CheckEntry {
  const approval = result.bypasses?.findLast(({ checkIds }) => checkIds.includes(item.id));
  const outcome = resultOf(item, approval !== undefined);
  const message = item.withoutReuse ?? item.message;
  const broken = outcome === "failed" || outcome === "waived";
  const lineEnd = broken ? message.indexOf("\n") : -1;
  // Why: The pull request shows a waived check as the person saw it, which was without its log.
  const output =
    (outcome === "failed" ? item.output : undefined) ??
    (lineEnd < 0 ? undefined : message.slice(lineEnd + 1));
  const rulecheck = item.kind === "rulecheck" ? result.rulecheck : undefined;
  return {
    id: item.id,
    name: item.stage?.displayName ?? item.id,
    kind: item.kind,
    result: outcome,
    note: lineEnd < 0 ? message : message.slice(0, lineEnd),
    output: output ? lastOutput(storable(output)) : undefined,
    ci: item.ci && { run: item.ci.run, jobs: item.ci.checks.length },
    waiver: approval && {
      by: approval.actorName || approval.actor,
      reason: approval.reason,
      at: approval.at,
      questionId: approval.questionId,
      policyDigest: approval.policyDigest,
      state: item.state,
      attempt: item.attempt,
    },
    skippedBy: item.skippedBy,
    findings: rulecheck?.findings,
    findingsOmitted: rulecheck?.findingsOmitted,
  };
}

/* Why: An approval stays valid when its check passes on a later run of the same commit. The check then passed by itself. */
function resultOf(item: DecisionItem, approved: boolean): CheckEntry["result"] {
  if (item.state === "passed") return "passed";
  if (item.state === "skipped" && !item.unrun) return "not_needed";
  return approved ? "waived" : "failed";
}

export function lastOutput(text: string, maxLines = 40, maxBytes = 4096): string {
  const lines = text.split("\n").slice(-maxLines);
  while (lines.length > 1 && Buffer.byteLength(lines.join("\n")) > maxBytes) lines.shift();
  const bytes = Buffer.from(lines.join("\n"));
  if (bytes.length <= maxBytes) return bytes.toString();
  let start = bytes.length - maxBytes;
  // Why: A cut inside a character would add replacement characters, which are longer than the limit.
  while ((bytes[start]! & 0xc0) === 0x80) start += 1;
  return bytes.subarray(start).toString();
}

/* Invariant: Postgres refuses NUL and lone surrogates in jsonb, and the record is saved in the transaction that accepts the work. */
function storable(text: string): string {
  return text.toWellFormed().replaceAll("\0", "\uFFFD");
}

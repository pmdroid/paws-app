import { rulecheckPasses, type DecisionItem } from "../closeout-spec";
import { settledCheck, type CheckEntry, type CheckRecord } from "../core";
import { profileNotes } from "./summary";
import type { GateResult, RulecheckEvaluation } from "./types";

export type { CheckRecord } from "../core";

const MAX_LINES = 40;
const MAX_BYTES = 4096;

type Results = Pick<GateResult, "bypasses" | "rulecheck">;

export function buildCheckRecord(
  result: Results & Pick<GateResult, "outcome" | "base" | "head" | "decision" | "error">,
  message: string | undefined = result.decision?.message ?? result.error,
): CheckRecord {
  // Why: Rulecheck runs before the decision, so it can have a result when there is none.
  const items =
    result.decision?.items ?? (result.rulecheck ? [rulecheckItem(result.rulecheck)] : []);
  const record: CheckRecord = {
    commit: result.head,
    base: result.base,
    result: result.outcome,
    message,
    notes: profileNotes(result.decision),
    checks: items.map((item) => entry(item, result)),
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
  const rulecheck = item.kind === "rulecheck" ? result.rulecheck : undefined;
  const printed = rulecheck?.outcome === "unjudged" ? rulecheck.stderrTail : item.output;
  // Why: With output of its own, the message is all explanation. Only CI repeats its log there.
  const lineEnd = broken && (item.ci || !printed) ? message.indexOf("\n") : -1;
  // Why: The pull request shows a waived check as the person saw it, which was without its log.
  const output =
    (outcome === "failed" && printed ? printed : undefined) ??
    (lineEnd < 0 ? undefined : message.slice(lineEnd + 1));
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
  if (item.state === "skipped" && settledCheck(item) && !item.unrun) return "not_needed";
  return approved ? "waived" : "failed";
}

function lastOutput(text: string, maxLines = MAX_LINES, maxBytes = MAX_BYTES): string {
  const lines = text.trimEnd().split("\n").slice(-maxLines);
  while (lines.length > 1 && Buffer.byteLength(lines.join("\n")) > maxBytes) lines.shift();
  const bytes = Buffer.from(lines.join("\n"));
  if (bytes.length <= maxBytes) return bytes.toString();
  let start = bytes.length - maxBytes;
  // Why: A cut inside a character would add replacement characters, which are longer than the limit.
  while ((bytes[start]! & 0xc0) === 0x80) start += 1;
  return bytes.subarray(start).toString();
}

/* Why: The log has all of stdout before stderr, so its end alone can miss a failure that stdout explains.
   A command can print the line between them too, so the end of every part is kept. */
export function lastOfStreams(log: string): string {
  const split = log.replace(/^STDOUT\n/, "").split("\nSTDERR\n");
  const parts = split.map((part, index) =>
    split.length > 2 && index > 0 ? `STDERR\n${part}` : part,
  );
  return lastOfParts(parts.filter((part) => part.trimEnd() !== "STDERR"));
}

export function lastOfParts(texts: readonly string[]): string {
  const parts = texts
    .map((part) => part.trimEnd())
    .filter((part) => part !== "")
    .slice(-MAX_LINES);
  const share = (limit: number) => Math.floor(limit / parts.length);
  const kept = parts.map((part) => lastOutput(part, share(MAX_LINES), share(MAX_BYTES) - 1));
  // Why: What one part leaves over goes to the others.
  for (const [index, part] of parts.entries()) {
    const others = kept.filter((_, other) => other !== index).map((text) => `${text}\n`);
    const lines = others.join("").split("\n").length - 1;
    const bytes = Buffer.byteLength(others.join(""));
    kept[index] = lastOutput(part, MAX_LINES - lines, MAX_BYTES - bytes);
  }
  return kept.join("\n");
}

export function rulecheckItem(check: RulecheckEvaluation): DecisionItem {
  const failed = check.outcome === "findings" ? "failed" : "missing";
  return {
    id: "rulecheck",
    kind: "rulecheck",
    state: rulecheckPasses(check, check.mode) ? "passed" : failed,
    message: rulecheckSummary(check),
  };
}

function rulecheckSummary(check: RulecheckEvaluation): string {
  const count = check.findings.length + (check.findingsOmitted ?? 0);
  if (check.mode === "enforce" && check.baselineAllowed)
    return `rulecheck: ${count} findings allowed by new baseline entries (high-risk approval before merge)`;
  const mode = check.mode === "shadow" ? "monitor" : "fail";
  const reason = check.outcome === "unjudged" ? ` — unjudged: ${check.reason ?? "no verdict"}` : "";
  return `rulecheck: ${count} findings (${mode})${reason}`;
}

/* Invariant: Postgres refuses NUL and lone surrogates in jsonb, and the record is saved in the transaction that accepts the work. */
function storable(text: string): string {
  return text.toWellFormed().replaceAll("\0", "\uFFFD");
}

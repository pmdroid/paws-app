import { journalCaught } from "../../journal";
import Ajv2020 from "ajv/dist/2020";
import type { AnySchema, ErrorObject, ValidateFunction } from "ajv/dist/2020";
import type { AcceptanceSnapshot } from "../../core";
import type { Finding, Severity, IssueMatch, PointAnswer } from "../types";
import evidenceSchema from "../schema/evidence.schema.json" with { type: "json" };

const SEVERITIES = new Set<Severity>(["P0", "P1", "P2", "P3"]);

const MAX_FINDINGS = 10;
const MAX_TEXT = 600;

const EXPLANATION = "What is wrong, in at most three sentences. No label prefix.";
const EVIDENCE = "The concrete input or call sequence that triggers it, or the check you ran.";

const SEVERITY_SCALE = [
  "P0: data loss, a security break, or a wrong merge reachable in production today.",
  "P1: a reachable defect in changed code with a concrete trigger that causes a wrong state, a stuck or revived item, or a failed command.",
  "P2: a defect that needs an unusual race or input, or a missing test for new behaviour.",
  "P3: style, duplication, efficiency, naming and documentation.",
  "A race that needs concurrent events during an `await` is P2 unless reproduced.",
];

export const FINDING_FORMAT = [
  "Reply with a JSON object containing the findings array and, when asked, issueMatch. Send no other text.",
  "Each finding has these fields and no others:",
  "- severity: P0, P1, P2, or P3. P0 is the most severe.",
  ...SEVERITY_SCALE.map((line) => `  - ${line}`),
  "- location: path:line in the head commit, such as src/app.ts:42. 1 to 512 characters. Use the line the change added or edited that causes the problem. When the change breaks code it did not edit, use the changed line that breaks it.",
  `- explanation: ${EXPLANATION} Name every place in the change where the same problem occurs so the fixer fixes all of them, not one line. 1 to ${MAX_TEXT} characters.`,
  `- evidence: ${EVIDENCE} 1 to ${MAX_TEXT} characters.`,
  `At most ${MAX_FINDINGS} findings. An empty array means you found nothing.`,
].join("\n");

export type ParsedFindings =
  | { ok: true; findings: Finding[]; issueMatch?: IssueMatch }
  | { ok: false; reason: string };

let compiled: ValidateFunction | undefined;

const matchSchema = evidenceSchema.$defs.review.properties.issueMatch;
let validateMatch: ValidateFunction<IssueMatch> | undefined;

function checkedMatch(
  value: unknown,
  acceptance?: AcceptanceSnapshot,
  decisions?: readonly string[],
): IssueMatch | undefined {
  validateMatch ??= new Ajv2020({ strict: false }).compile<IssueMatch>(matchSchema);
  if (!validateMatch(value)) return;
  if (acceptance && acceptance.hash !== value.hash) return;
  const expected = acceptance?.scenarios.slice(0, 20) ?? value.points;
  const byId = new Map(value.points.map((point) => [point.id, point]));
  if (byId.size !== value.points.length || byId.size !== expected.length) return;
  const points: PointAnswer[] = [];
  for (const { id } of expected) {
    const point = byId.get(id);
    if (!point || !point.reason.trim()) return;
    const proof = point.proof?.trim();
    const unsupported =
      (point.verdict === "met" && !proof) ||
      (point.verdict === "settled" &&
        (!proof || (decisions !== undefined && !decisions.includes(proof))));
    points.push({
      id,
      verdict: unsupported ? "unclear" : point.verdict,
      reason: point.reason.trim(),
      ...(proof ? { proof } : {}),
    });
  }
  return {
    ...value,
    points,
    notChecked: acceptance ? acceptance.scenarios.length - points.length : value.notChecked,
  };
}

export function uncheckedMatch(acceptance: AcceptanceSnapshot): IssueMatch {
  return {
    hash: acceptance.hash,
    points: [],
    notAskedFor: [],
    notChecked: acceptance.scenarios.length,
  };
}

export function parseFindings(
  text: string,
  acceptance?: AcceptanceSnapshot,
  decisions?: readonly string[],
): ParsedFindings {
  const validate = (value: unknown) => validateParsed(value, acceptance, decisions);
  const trimmed = text.trim();
  if (!trimmed) return { ok: false, reason: "the reviewer returned no text" };
  const fenced = lastParsed(fenceBodies(text));
  if (fenced.sawJson) return validate(fenced.value);
  const whole = tryParse(trimmed);
  if (whole.ok) return validate(whole.value);
  const start = text.indexOf("{");
  if (start >= 0 && text.lastIndexOf("}") > start && !trimmed.startsWith("[")) {
    const inner = tryParse(text.slice(start, text.lastIndexOf("}") + 1));
    if (inner.ok && isRecord(inner.value) && "findings" in inner.value)
      return validate(inner.value);
    if (trimmed.startsWith("{")) return { ok: false, reason: "reply was not valid JSON" };
  }
  const slices = bracketSlices(text);
  for (const slice of slices) {
    const inner = tryParse(slice);
    if (inner.ok) return validate(inner.value);
  }
  if (slices.length > 0) return { ok: false, reason: "reply was not valid JSON" };
  return { ok: false, reason: "reply did not contain a JSON array" };
}

export function reaskPrompt(reason: string, match = false): string {
  return [
    "The previous review did not match the requested format.",
    reason,
    match
      ? "Include findings and the complete issueMatch for the original points."
      : "Include only findings.",
    FINDING_FORMAT,
  ].join("\n\n");
}

export function convertPrompt(match = false): string {
  return [
    match
      ? "Convert the findings and issueMatch from your review above into the required JSON format. Keep the original point ids and hash."
      : "Convert only the findings from your review above into the required JSON format.",
    "Do not run commands, inspect files, re-review the change, or add findings that were not already reported above.",
    "If the review above found no defects, return an empty findings array.",
    FINDING_FORMAT,
  ].join("\n\n");
}

/* Why: Structured output
 * from OpenAI and Anthropic requires an object at the top level, so the array is wrapped.
 */
export function findingsJsonSchema(match = false): AnySchema {
  const issueMatch = structuredClone(matchSchema);
  // Why: Structured output requires every property, including an empty proof for an unclear point.
  issueMatch.properties.points.items.required.push("proof");
  return {
    type: "object",
    additionalProperties: false,
    required: match ? ["findings", "issueMatch"] : ["findings"],
    properties: { findings: commandFindingsSchema(), ...(match ? { issueMatch } : {}) },
  };
}

function commandFindingsSchema(): AnySchema {
  const findings = findingsSchema(evidenceSchema as unknown) as Record<string, unknown>;
  const item = findings.items;
  if (!isRecord(item) || !isRecord(item.properties)) {
    throw new Error("evidence schema findings have no item properties");
  }
  const fields = item.properties;
  return {
    ...findings,
    maxItems: MAX_FINDINGS,
    items: {
      ...item,
      properties: {
        ...fields,
        severity: { ...field(fields.severity), description: SEVERITY_SCALE.join("\n") },
        explanation: {
          ...field(fields.explanation),
          maxLength: MAX_TEXT,
          description: EXPLANATION,
        },
        evidence: { ...field(fields.evidence), maxLength: MAX_TEXT, description: EVIDENCE },
      },
    },
  };
}

function field(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new Error("evidence schema finding field is not an object");
  return value;
}

function validateParsed(
  parsed: unknown,
  acceptance?: AcceptanceSnapshot,
  decisions?: readonly string[],
): ParsedFindings {
  const value =
    isRecord(parsed) &&
    Object.keys(parsed).every((key) => key === "findings" || key === "issueMatch") &&
    "findings" in parsed
      ? parsed.findings
      : parsed;
  const validate = findingsValidator();
  if (!validate(value)) return { ok: false, reason: schemaReason(validate.errors) };
  if (!Array.isArray(value) || !value.every(isFinding)) {
    return { ok: false, reason: "findings do not match the evidence schema" };
  }
  const issueMatch =
    isRecord(parsed) && "issueMatch" in parsed
      ? checkedMatch(parsed.issueMatch, acceptance, decisions)
      : undefined;
  return { ok: true, findings: value, ...(issueMatch ? { issueMatch } : {}) };
}

function schemaReason(errors: ErrorObject[] | null | undefined): string {
  if (!errors || errors.length === 0) return "findings do not match the evidence schema";
  return errors
    .map((error) => `${error.instancePath || "/"} ${error.message ?? "is invalid"}`.trim())
    .join("; ");
}

function findingsValidator(): ValidateFunction {
  if (compiled) return compiled;
  const parsed: unknown = evidenceSchema;
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  compiled = ajv.compile(findingsSchema(parsed));
  return compiled;
}

function findingsSchema(root: unknown): AnySchema {
  const review = defs(root).review;
  if (!isRecord(review)) throw new Error("evidence schema has no review definition");
  const properties = review.properties;
  if (!isRecord(properties)) throw new Error("evidence schema review has no properties");
  const findings = properties.findings;
  if (!isRecord(findings)) throw new Error("evidence schema has no findings array");
  return findings;
}

function defs(root: unknown): Record<string, unknown> {
  if (!isRecord(root)) throw new Error("evidence schema is not an object");
  const nested = root.$defs;
  if (!isRecord(nested)) throw new Error("evidence schema has no definitions");
  return nested;
}

function fenceBodies(text: string): string[] {
  const bodies: string[] = [];
  const fence = /```(?:json)?[^\n]*\n([\s\S]*?)```/gi;
  for (const match of text.matchAll(fence)) {
    const body = match[1]?.trim();
    if (body) bodies.push(body);
  }
  return bodies;
}

function lastParsed(bodies: string[]): { sawJson: boolean; value: unknown } {
  for (let index = bodies.length - 1; index >= 0; index -= 1) {
    const body = bodies[index];
    if (body === undefined) continue;
    const parsed = tryParse(body);
    if (parsed.ok) return { sawJson: true, value: parsed.value };
  }
  return { sawJson: false, value: undefined };
}

function bracketSlices(text: string): string[] {
  const end = text.lastIndexOf("]");
  const slices: string[] = [];
  for (
    let start = text.indexOf("[");
    start !== -1 && start < end;
    start = text.indexOf("[", start + 1)
  )
    slices.push(text.slice(start, end + 1));
  return slices;
}

function tryParse(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch (caughtError1) {
    journalCaught(caughtError1, "findings.tryParse.parse", null);
    return { ok: false };
  }
}

function isFinding(value: unknown): value is Finding {
  if (!isRecord(value)) return false;
  const keys = Object.keys(value);
  return (
    keys.length === 4 &&
    isSeverity(value.severity) &&
    typeof value.location === "string" &&
    typeof value.explanation === "string" &&
    typeof value.evidence === "string"
  );
}

function isSeverity(value: unknown): value is Severity {
  return typeof value === "string" && SEVERITIES.has(value as Severity);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

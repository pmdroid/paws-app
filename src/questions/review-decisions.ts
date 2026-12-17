import { clipBytes } from "../core";
import {
  answeredReviewDecisionRowsSteps,
  journal,
  type AnsweredReviewDecisionRow,
  type Q,
  type Steps,
} from "../db";
import { answerer, canAnswer } from "./answerers";
import type { QuestionOption } from "./channel";

const ATTRIBUTION = /\n\s*\n[^\p{L}\n]*written by [^\n]*\bon [^\n]*behalf[^\p{L}\n]*$/iu;
const EXCLUDED_DECISION_REASONS = new Set(["linked_pull_request"]);
const AUTOMATED_ANSWERERS = new Set(["paws"]);
const DECISION_QUESTION_BYTES = 200;
const MARKDOWN_LINK = /\[([^\]\n]*)\]\(([^)\s]*)\)/g;
const LINEAR_ISSUE_URL = /linear\.app\/[^/]+\/issue\/([a-z][a-z0-9]*-\d+)/i;
const SENTENCE_BREAK = /(?<=[.?!][*_`'")\]]*)\s+(?=[^\p{Ll}])/u;
const QUESTION_END = /\?[*_`'")\]]*$/;

function unlink(text: string): string {
  return text.replace(MARKDOWN_LINK, (_match, label: string, url: string) => {
    const key = LINEAR_ISSUE_URL.exec(url)?.[1]?.toUpperCase();
    const target = key ?? url;
    return label.toUpperCase().includes(target.toUpperCase()) ? label : `${label} (${target})`;
  });
}

function decisionText(text: string): string {
  return unlink(text).replaceAll("→", "->").replace(/\s+/g, " ").trim();
}

type DecisionKind = "agent" | "clarification";

function isDecisionKind(kind: string): kind is DecisionKind {
  return kind === "agent" || kind === "clarification";
}

function authorizedHumanAnswerer(kind: DecisionKind, answeredBy: string | null): boolean {
  if (answeredBy === null) return false;
  const id = answeredBy.trim();
  if (!id || AUTOMATED_ANSWERERS.has(id.toLowerCase())) return false;
  const actor = answerer(id);
  return actor !== null && canAnswer({ kind }, actor);
}

function parseOptions(optionsJson: string | null, questionId: string): readonly QuestionOption[] {
  if (optionsJson === null) return [];
  try {
    const parsed = JSON.parse(optionsJson) as unknown;
    return Array.isArray(parsed) ? (parsed as QuestionOption[]) : [];
  } catch (error) {
    journal(
      `review-decisions parse options failed question=${questionId}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return [];
  }
}

function resolveOptionLabel(options: readonly QuestionOption[], text: string): string | null {
  const wanted = text.toLowerCase();
  for (const option of options) {
    if (typeof option === "string") {
      if (option.trim().toLowerCase() === wanted) return option;
      continue;
    }
    if (typeof option !== "object" || option === null || typeof option.value !== "string") continue;
    const value = option.value.trim();
    const label =
      typeof option.label === "string" && option.label.trim().length > 0
        ? option.label.trim()
        : value;
    if (value.toLowerCase() === wanted || label.toLowerCase() === wanted) return label;
  }
  return null;
}

function normalizeDecisionAnswer(row: AnsweredReviewDecisionRow): string | null {
  if (row.answer === null) return null;
  const stripped = row.answer.trim().replace(ATTRIBUTION, "").trim();
  if (!stripped) return null;
  const options = parseOptions(row.options, row.id);
  const chosen = resolveOptionLabel(options, stripped) ?? stripped;
  const normalized = decisionText(chosen);
  return normalized.length > 0 ? normalized : null;
}

function decisionQuestion(body: string): string | null {
  const flat = decisionText(body.trim().replace(ATTRIBUTION, ""));
  if (!flat) return null;
  const sentences = flat.split(SENTENCE_BREAK);
  const chosen = sentences.find((sentence) => QUESTION_END.test(sentence)) ?? sentences[0]!;
  return clipBytes(chosen, DECISION_QUESTION_BYTES, "…");
}

export function* itemReviewDecisionsSteps(q: Q, itemId: string): Steps<string[]> {
  const rows = yield* answeredReviewDecisionRowsSteps(q, itemId);
  const resolved: string[] = [];
  for (const row of rows) {
    if (!isDecisionKind(row.kind)) continue;
    if (row.reason !== null && EXCLUDED_DECISION_REASONS.has(row.reason)) continue;
    if (!authorizedHumanAnswerer(row.kind, row.answeredBy)) continue;
    const text = normalizeDecisionAnswer(row);
    if (text === null) continue;
    const asked = decisionQuestion(row.body);
    resolved.push(asked === null ? text : `${asked} → ${text}`);
  }
  const deduped: string[] = [];
  const seen = new Set<string>();
  for (let index = resolved.length - 1; index >= 0; index -= 1) {
    const entry = resolved[index]!;
    if (seen.has(entry)) continue;
    seen.add(entry);
    deduped.push(entry);
  }
  deduped.reverse();
  return deduped;
}

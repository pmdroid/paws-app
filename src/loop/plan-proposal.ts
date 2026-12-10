import {
  checkSubIssueSections,
  renderSubIssue,
  validateSubIssueDrafts,
  type FiledSubIssue,
  type SubIssueDraft,
  type SubIssueSections,
} from "../core";
import type { QuestionOption } from "../questions";

/** The instruction for a read-only plan turn. The drafts come back as one JSON block. */
export const PLAN_PROMPT = [
  "Plan the requested work as sub-issues of this Linear issue. Do not change any files; this turn is read-only.",
  "Read the repository first, including its Closeout policy in .agents/closeout.yaml when it exists, so every sub-issue is small enough for one pull request and names how Closeout proves it done.",
  "Start each title with a capitalized imperative verb and keep it to one line of at most 255 characters.",
  "For each sub-issue, give the problem, supporting evidence, the change as a list of lines with at least one starting with decided:, hard cases, acceptance criteria, what to leave alone, and a size budget as an integer from 1 to 1000 changed lines.",
  "The acceptance criteria name the Closeout checks the change must pass and any visual proof (screenshots of which screens) it needs.",
  "Order the sub-issues so each one only depends on earlier ones, and list in blockedBy the zero-based positions of the earlier sub-issues that must merge first.",
  "End your final message with exactly one fenced json block in this shape, after a short summary of the plan:",
  '```json\n{"subIssues":[{"title":"...","problem":"...","evidence":"...","change":["decided: ..."],"hardCases":"...","acceptance":["..."],"leaveAlone":"...","sizeBudget":200,"blockedBy":[]}]}\n```',
].join("\n\n");

export const PLAN_MOCKS_PROMPT = [
  "Mocks: when the idea has a user interface, write each screen as a self-contained HTML file in this workspace, outside ./repository, which stays read-only.",
  "Render each screen to a PNG at 1440x900 with a headless browser if this runner has one, for example `bunx playwright screenshot --viewport-size=1440,900 screen.html screen.png`, and publish each PNG with publish_artifact.",
  "If no browser works, publish the HTML file with publish_artifact instead and say so. Make no mocks for an idea without a user interface.",
].join("\n");

export type PlanResult = { summary: string; drafts: SubIssueDraft[] };

/** Read the summary and the drafts from the plan turn's final message. */
export function parsePlanResult(text: string): PlanResult {
  const blocks = [...text.matchAll(/```(?:json)?\s*\n([\s\S]*?)```/g)];
  const block = blocks.at(-1);
  const raw = block ? block[1]! : text.trim();
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error("The plan did not end with a JSON block of sub-issues");
  }
  const subIssues =
    value && typeof value === "object" && !Array.isArray(value)
      ? (value as { subIssues?: unknown }).subIssues
      : value;
  if (!Array.isArray(subIssues)) throw new Error("A plan proposes at least one sub-issue");
  const problems = subIssues.flatMap(checkSubIssueSections);
  if (problems.length) throw new Error(problems.join("\n"));
  const sections = subIssues as (SubIssueSections & { blockedBy?: unknown })[];
  const drafts = validateSubIssueDrafts(
    sections.map((entry) => ({
      title: entry.title,
      description: renderSubIssue(entry),
      acceptanceCriteria: entry.acceptance,
      blockedBy: entry.blockedBy,
    })),
  );
  const summary = block ? text.slice(0, block.index).trim() : "";
  return { summary, drafts };
}

export const PLAN_CREATE = (count: number) => `Create ${count} sub-issue${count === 1 ? "" : "s"}`;
export const PLAN_EDIT = "Edit";
export const PLAN_DISCARD = "Discard";

export function planOptions(count: number): QuestionOption[] {
  return [PLAN_CREATE(count), PLAN_EDIT, PLAN_DISCARD];
}

export type PlanDecision = "create" | "discard" | "edit-ask" | "edit";

/**
 * Only an exact choice files or discards: the button label, or the bare word
 * Create or Discard. A bare Edit asks what to change. Any other reply, even one
 * that starts with "Create a fourth sub-issue", is an edit for the next turn.
 */
export function planDecision(answer: string, count: number): PlanDecision {
  const text = answer.trim().replace(/[.!]$/, "").replace(/\s+/g, " ").toLowerCase();
  if (text === "create" || text === PLAN_CREATE(count).toLowerCase()) return "create";
  if (text === PLAN_DISCARD.toLowerCase()) return "discard";
  if (text === PLAN_EDIT.toLowerCase()) return "edit-ask";
  return "edit";
}

export const PLAN_EDIT_QUESTION =
  "What should change in the proposed sub-issues? Your reply starts the next planning turn. You can also reply Create or Discard.";

/** The elicitation body: the proposal, in blocks order, then the choice. */
export function planProposalBody(identifier: string, plan: PlanResult): string {
  const lines = [
    `Proposed sub-issues for ${identifier}:`,
    ...(plan.summary ? ["", plan.summary] : []),
  ];
  for (const [index, draft] of plan.drafts.entries()) {
    lines.push("", `**${index + 1}. ${draft.title}**`);
    if (draft.blockedBy.length)
      lines.push(`Blocked by ${draft.blockedBy.map((position) => position + 1).join(", ")}.`);
    if (draft.description) lines.push("", draft.description);
    lines.push("", ...draft.acceptanceCriteria.map((line) => `- [ ] ${line}`));
  }
  lines.push(
    "",
    `Create files the sub-issues under ${identifier} in this order. Nothing is delegated. Edit takes your reply as the next planning turn; Discard files nothing.`,
  );
  return lines.join("\n");
}

/** The next turn after an edit: the proposal on the table and the requested change. */
export function planEditHandoff(drafts: readonly SubIssueDraft[], change: string): string {
  return [
    "The team asked to change the proposed sub-issues before filing them.",
    `Current proposal: ${JSON.stringify({ subIssues: drafts })}`,
    `Requested change: ${change.trim()}`,
    "Each current description holds its sections as Markdown headings. Propose the complete revised list using the required fields in the planning instructions: move each heading's text into its own field (problem, evidence, change, hardCases, leaveAlone, sizeBudget) and acceptanceCriteria into acceptance.",
  ].join("\n");
}

/** The one response that ends the session after Create. */
export function planFiledResponse(identifier: string, filed: readonly FiledSubIssue[]): string {
  const links = filed.map((issue) =>
    issue.url ? `[${issue.identifier}](<${issue.url}>)` : issue.identifier,
  );
  return `Created ${filed.length} sub-issue${filed.length === 1 ? "" : "s"} under ${identifier} in blocks order: ${links.join(", ")}. Nothing was delegated; delegate the first one to start.`;
}

export const PLAN_DISCARDED = "Discarded the proposal. Nothing was filed.";

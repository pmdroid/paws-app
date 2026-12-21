import {
  checkSubIssueSections,
  renderSubIssue,
  validateSubIssueDrafts,
  type FiledSubIssue,
  type PlanProject,
  type SubIssueDraft,
  type SubIssueSections,
} from "../core";
import type { QuestionOption } from "../questions";

const PLAN_RULES = [
  "Read the repository first, including its Closeout policy in .agents/closeout.yaml when it exists, so every sub-issue is small enough for one pull request and names how Closeout proves it done.",
  "Start each title with a capitalized imperative verb and keep it to one line of at most 255 characters.",
  "For each sub-issue, give the problem, supporting evidence, the change as a list of lines with at least one starting with decided:, hard cases, acceptance criteria, what to leave alone, and a size budget as an integer from 1 to 1000 changed lines.",
  "The acceptance criteria name the Closeout checks the change must pass and any visual proof (screenshots of which screens) it needs.",
  "Order the sub-issues so each one only depends on earlier ones, and list in blockedBy the zero-based positions of the earlier sub-issues that must merge first.",
  "End your final message with exactly one fenced json block in this shape, after a short summary of the plan:",
  '```json\n{"subIssues":[{"title":"...","problem":"...","evidence":"...","change":["decided: ..."],"hardCases":"...","acceptance":["..."],"leaveAlone":"...","sizeBudget":200,"blockedBy":[]}]}\n```',
];

/** The instruction for a read-only plan turn. The drafts come back as one JSON block. */
export const PLAN_PROMPT = [
  "Plan the requested work as sub-issues of this issue. Do not change any files; this turn is read-only.",
  ...PLAN_RULES,
].join("\n\n");

/**
 * The plan turn for work with no source. The plan is the same, but there is no issue tracker to
 * file it in: Paws shows it on the Paws session as the work's response.
 */
export const PAWS_PLAN_PROMPT = [
  "Plan the requested work as a list of pieces of work, each small enough for one pull request. Do not change any files; this turn is read-only. The plan is shown on this Paws session as your answer; nothing is filed from it.",
  ...PLAN_RULES,
].join("\n\n");

export type PlanResult = { summary: string; drafts: SubIssueDraft[]; project?: PlanProject };

function planBlock(text: string, what: string): { summary: string; value: unknown } {
  const blocks = [...text.matchAll(/```(?:json)?\s*\n([\s\S]*?)```/g)];
  const block = blocks.at(-1);
  const raw = block ? block[1]! : text.trim();
  try {
    return { summary: block ? text.slice(0, block.index).trim() : "", value: JSON.parse(raw) };
  } catch {
    throw new Error(`The plan did not end with a JSON block of ${what}`);
  }
}

function planDrafts(entries: unknown): SubIssueDraft[] {
  if (!Array.isArray(entries)) throw new Error("A plan proposes at least one sub-issue");
  const problems = entries.flatMap(checkSubIssueSections);
  if (problems.length) throw new Error(problems.join("\n"));
  const sections = entries as (SubIssueSections & { blockedBy?: unknown })[];
  return validateSubIssueDrafts(
    sections.map((entry) => ({
      title: entry.title,
      description: renderSubIssue(entry),
      acceptanceCriteria: entry.acceptance,
      blockedBy: entry.blockedBy,
    })),
  );
}

/** Read the summary and the drafts from the plan turn's final message. */
export function parsePlanResult(text: string): PlanResult {
  const { summary, value } = planBlock(text, "sub-issues");
  const subIssues =
    value && typeof value === "object" && !Array.isArray(value)
      ? (value as { subIssues?: unknown }).subIssues
      : value;
  return { summary, drafts: planDrafts(subIssues) };
}

export const PLAN_CREATE = (count: number, project = false) =>
  project
    ? `Create project with ${count} issue${count === 1 ? "" : "s"}`
    : `Create ${count} sub-issue${count === 1 ? "" : "s"}`;
export const PLAN_CREATE_DELEGATE = "Create and delegate the first issue";
export const PLAN_EDIT = "Edit";
export const PLAN_DISCARD = "Discard";

export function planOptions(count: number, project = false): QuestionOption[] {
  return project
    ? [PLAN_CREATE(count, true), PLAN_CREATE_DELEGATE, PLAN_DISCARD]
    : [PLAN_CREATE(count), PLAN_EDIT, PLAN_DISCARD];
}

export type PlanDecision = "create" | "create-delegate" | "discard" | "edit-ask" | "edit";

/**
 * Only an exact choice files or discards: the button label, or the bare word
 * Create or Discard. A bare Edit asks what to change. Any other reply, even one
 * that starts with "Create a fourth sub-issue", is an edit for the next turn.
 */
function planText(answer: string): string {
  return answer.trim().replace(/[.!]$/, "").replace(/\s+/g, " ").toLowerCase();
}

export function planDecision(answer: string, count: number, project = false): PlanDecision {
  const text = planText(answer);
  if (text === "create" || text === PLAN_CREATE(count, project).toLowerCase()) return "create";
  if (project && text === PLAN_CREATE_DELEGATE.toLowerCase()) return "create-delegate";
  if (text === PLAN_DISCARD.toLowerCase()) return "discard";
  if (text === PLAN_EDIT.toLowerCase()) return "edit-ask";
  return "edit";
}

export const PLAN_EDIT_QUESTION =
  "What should change in the proposed sub-issues? Your reply starts the next planning turn. You can also reply Create or Discard.";

function planDraftLines(plan: PlanResult): string[] {
  const lines: string[] = [];
  for (const [index, draft] of plan.drafts.entries()) {
    lines.push("", `**${index + 1}. ${draft.title}**`);
    if (draft.blockedBy.length)
      lines.push(`Blocked by ${draft.blockedBy.map((position) => position + 1).join(", ")}.`);
    if (draft.description) lines.push("", draft.description);
    lines.push("", ...draft.acceptanceCriteria.map((line) => `- [ ] ${line}`));
  }
  return lines;
}

/**
 * The response that ends a plan for work with no source: its summary and its pieces of work in
 * blocks order. A final message whose plan can't be read is shown as the agent wrote it.
 */
export function planSessionResponse(identifier: string, body: string): string {
  let plan: PlanResult;
  try {
    plan = parsePlanResult(body);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return body;
  }
  return [
    `Proposed plan for ${identifier}:`,
    ...(plan.summary ? ["", plan.summary] : []),
    ...planDraftLines(plan),
  ].join("\n");
}

/**
 * The elicitation body: the proposal, in blocks order, then the choice. `inPaws` is work with no
 * Linear issue, whose steps are saved as work items in Paws.
 */
export function planProposalBody(identifier: string, plan: PlanResult, inPaws = false): string {
  const { project } = plan;
  const lines = project
    ? [
        `Proposed project for ${identifier}: **${project.name}**`,
        "",
        project.description,
        ...project.mocks.map((url, index) => `\n![Mock ${index + 1}](<${url}>)`),
        ...(plan.summary ? ["", plan.summary] : []),
        "",
        "Issues, each blocking the next:",
      ]
    : [
        inPaws ? `Proposed steps for ${identifier}:` : `Proposed sub-issues for ${identifier}:`,
        ...(plan.summary ? ["", plan.summary] : []),
      ];
  lines.push(...planDraftLines(plan));
  lines.push(
    "",
    inPaws
      ? `Create saves the steps as work in Paws under ${identifier}, in this order, and completes ${identifier}. Nothing starts until someone starts it from the dashboard. Edit takes your reply as the next planning turn; Discard saves nothing.`
      : project
        ? `Create makes the project in ${identifier}'s team, files the issues in it in this order and completes ${identifier}. Nothing is delegated unless you choose ${PLAN_CREATE_DELEGATE}. Any other reply is the next planning turn; Discard files nothing.`
        : `Create files the sub-issues under ${identifier} in this order. Nothing is delegated. Edit takes your reply as the next planning turn; Discard files nothing.`,
  );
  return lines.join("\n");
}

/** The next turn after an edit: the proposal on the table and the requested change. */
export function planEditHandoff(
  drafts: readonly SubIssueDraft[],
  change: string,
  project?: PlanProject | null,
): string {
  return [
    "The team asked to change the proposed sub-issues before filing them.",
    `Current proposal: ${JSON.stringify(project ? { project, issues: drafts } : { subIssues: drafts })}`,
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

export function planProjectResponse(
  project: { name: string; url: string | null },
  filed: readonly FiledSubIssue[],
  delegated?: FiledSubIssue | null,
): string {
  const link = project.url ? `[${project.name}](<${project.url}>)` : project.name;
  const issues = filed.map((issue, index) =>
    issue.url
      ? `${index + 1}. [${issue.identifier}](<${issue.url}>)`
      : `${index + 1}. ${issue.identifier}`,
  );
  return [
    `Created the project ${link} with ${filed.length} issue${filed.length === 1 ? "" : "s"} in blocks order:`,
    ...issues,
    delegated
      ? `Delegated ${delegated.identifier} to Paws.`
      : "Nothing was delegated; delegate the first one to start.",
  ].join("\n");
}

export const PLAN_DISCARDED = "Discarded the proposal. Nothing was filed.";

/** The one response that ends the session after Create, for steps saved as work in Paws. */
export function planSavedResponse(
  identifier: string,
  saved: readonly { identifier: string; title: string }[],
): string {
  const names = saved.map((step) => `${step.identifier} ${step.title}`);
  return `Saved ${saved.length} step${saved.length === 1 ? "" : "s"} under ${identifier} as work in Paws, in blocks order: ${names.join(", ")}. Nothing has started; start the first one from the dashboard.`;
}
/** The one response that ends the session after Create. */
export function planFiledResponse(identifier: string, filed: readonly FiledSubIssue[]): string {
  const links = filed.map((issue) =>
    issue.url ? `[${issue.identifier}](<${issue.url}>)` : issue.identifier,
  );
  return `Created ${filed.length} sub-issue${filed.length === 1 ? "" : "s"} under ${identifier} in blocks order: ${links.join(", ")}. Nothing was delegated; delegate the first one to start.`;
}

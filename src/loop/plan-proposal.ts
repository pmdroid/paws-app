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

export const PROJECT_PLAN_PROMPT = [
  "Plan the requested idea as a new Linear project with issues. Do not change any files in ./repository; this turn is read-only. Work in this order.",
  "1. Read the idea and the repository, including its Closeout policy in .agents/closeout.yaml when it exists.",
  '2. Before drafting, consult at least one different agent with consult_agent, two in parallel when two are usable. Give each the same blind brief, without your own opinion: the idea and what you learned from the repository, and ask for the approach, what is in and out of scope, how to split the work into issues of about 300 to 800 changed lines, the risks, and the questions for the person. If consult_agent is not offered or refuses every agent, work alone and write "No other agent was available to consult" in the project description.',
  "3. Compare the replies. Where they disagree on something only the person can decide, ask once with ask_team, with all questions together. Otherwise decide yourself and say why in the project description.",
  "4. Mocks: when the idea has a user interface, write each screen as a self-contained HTML file in this workspace, outside ./repository. Render each screen to a PNG at 1440x900 with a headless browser if this runner has one, for example `bunx playwright screenshot --viewport-size=1440,900 screen.html screen.png`, and publish each PNG with publish_artifact. If no browser works, publish the HTML file with publish_artifact instead and say so. Make no mocks for an idea without a user interface.",
  "5. Optionally, ask one consulted agent with consult_agent to critique your draft before you end.",
  "6. End with the project block described below.",
  "The project description ends with a short section headed How this was planned: which agents you consulted, with which models, and what changed after their replies.",
  ...PLAN_PROMPT.split("\n\n").slice(2, 5),
  "List the issues in blocks order: each issue blocks the next one.",
  "End your final message with exactly one fenced json block in this shape, after a short summary of the plan. mocks holds the asset URLs you published and may be empty:",
  '```json\n{"project":{"name":"...","description":"..."},"issues":[{"title":"...","problem":"...","evidence":"...","change":["decided: ..."],"hardCases":"...","acceptance":["..."],"leaveAlone":"...","sizeBudget":200}],"mocks":[]}\n```',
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

function planDrafts(entries: unknown, chained: boolean): SubIssueDraft[] {
  if (!Array.isArray(entries)) throw new Error("A plan proposes at least one sub-issue");
  const problems = entries.flatMap(checkSubIssueSections);
  if (problems.length) throw new Error(problems.join("\n"));
  const sections = entries as (SubIssueSections & { blockedBy?: unknown })[];
  return validateSubIssueDrafts(
    sections.map((entry, index) => ({
      title: entry.title,
      description: renderSubIssue(entry),
      acceptanceCriteria: entry.acceptance,
      blockedBy: chained ? (index ? [index - 1] : []) : entry.blockedBy,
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
  return { summary, drafts: planDrafts(subIssues, false) };
}

export function parseProjectPlanResult(text: string): PlanResult {
  const { summary, value } = planBlock(text, "a project with issues");
  const input = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  const project = (input.project ?? {}) as Record<string, unknown>;
  const name = typeof project.name === "string" ? project.name.trim() : "";
  if (!name || name.length > 80 || /[\r\n]/.test(name))
    throw new Error("project.name must be one line of at most 80 characters.");
  if (typeof project.description !== "string" || !project.description.trim())
    throw new Error("project.description must be non-empty text.");
  const mocks = input.mocks ?? [];
  if (
    !Array.isArray(mocks) ||
    mocks.some((url) => typeof url !== "string" || !/^https:\/\/\S+$/.test(url))
  )
    throw new Error("mocks must be a list of published asset URLs.");
  return {
    summary,
    drafts: planDrafts(input.issues, true),
    project: { name, description: project.description.trim(), mocks: mocks as string[] },
  };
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

export function projectPlanChoice(answer: string): "create" | "discard" | null {
  const text = planText(answer);
  if (text === PLAN_DISCARD.toLowerCase()) return "discard";
  if (
    text === "create" ||
    text === PLAN_CREATE_DELEGATE.toLowerCase() ||
    /^create project with \d+ issues?$/.test(text)
  )
    return "create";
  return null;
}

export const PLAN_QUIET_MS = 60_000;

export const PLAN_NO_PROPOSAL =
  "There is no proposal to create yet. Paws posts one when the plan is ready; reply Discard to end the session.";

export const PLAN_EDIT_QUESTION =
  "What should change in the proposed sub-issues? Your reply starts the next planning turn. You can also reply Create or Discard.";

/** The elicitation body: the proposal, in blocks order, then the choice. */
export function planProposalBody(identifier: string, plan: PlanResult): string {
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
    : [`Proposed sub-issues for ${identifier}:`, ...(plan.summary ? ["", plan.summary] : [])];
  for (const [index, draft] of plan.drafts.entries()) {
    lines.push("", `**${index + 1}. ${draft.title}**`);
    if (draft.blockedBy.length)
      lines.push(`Blocked by ${draft.blockedBy.map((position) => position + 1).join(", ")}.`);
    if (draft.description) lines.push("", draft.description);
    lines.push("", ...draft.acceptanceCriteria.map((line) => `- [ ] ${line}`));
  }
  lines.push(
    "",
    project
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

export const PLAN_WITHHELD =
  "Paws stopped filing this plan: the planning work read a Connections tool whose grant was revoked, or the Slack agent and connections switch is off.";

export const PROPOSAL_WITHHELD =
  "Paws withheld this proposal: the work read a Connections tool whose grant was revoked, or the Slack agent and connections switch is off. Nothing from it will be filed.";

export const PLAN_WITHHELD_QUESTION = `${PLAN_WITHHELD} If the switch is off, turn it back on and reply to plan again. While a grant this conversation read stays revoked, Paws files no plan from it.`;

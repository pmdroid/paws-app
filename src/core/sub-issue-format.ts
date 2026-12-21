export type SubIssueSections = {
  title: string;
  problem: string;
  evidence: string;
  change: readonly string[];
  hardCases: string;
  acceptance: readonly string[];
  leaveAlone: string;
  sizeBudget: number;
};

const TITLE_PREFIXES = new Set([
  "bug",
  "feature",
  "chore",
  "task",
  "issue",
  "idea",
  "wip",
  "investigation",
  "improvement",
  "followup",
  "follow-up",
]);

const nonEmptyText = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;

function nonEmptyList(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && Array.from(value).every(nonEmptyText);
}

export function checkSubIssueSections(value: unknown, index: number): string[] {
  const prefix = `Sub-issue ${index + 1}: `;
  if (!value || typeof value !== "object" || Array.isArray(value))
    return [`${prefix}provide an object with the required fields.`];

  const sections = value as Partial<Record<keyof SubIssueSections, unknown>>;
  const problems: string[] = [];
  const title = typeof sections.title === "string" ? sections.title.trim() : "";
  const firstWord = title.split(/\s+/, 1)[0]!;
  if (
    title.length > 255 ||
    /[\r\n\u2028\u2029]/.test(title) ||
    !/^\p{Lu}\p{L}*$/u.test(firstWord) ||
    /(?:ing|ed)$/i.test(firstWord) ||
    TITLE_PREFIXES.has(firstWord.toLowerCase())
  )
    problems.push(
      "title must be one line of at most 255 characters and start with an imperative verb.",
    );

  for (const field of ["problem", "evidence", "hardCases", "leaveAlone"] as const) {
    if (!nonEmptyText(sections[field])) problems.push(`${field} must be non-empty text.`);
  }

  const { change, acceptance, sizeBudget } = sections;
  if (!nonEmptyList(change) || change.some((line) => /[\r\n\u2028\u2029]/.test(line.trim())))
    problems.push("change must be a non-empty list of lines.");
  if (
    !Array.isArray(change) ||
    !change.some((line) => typeof line === "string" && line.trimStart().startsWith("decided:"))
  )
    problems.push("change must include a line starting with `decided:`.");
  if (!nonEmptyList(acceptance)) problems.push("acceptance must be a non-empty list of criteria.");
  if (
    typeof sizeBudget !== "number" ||
    !Number.isInteger(sizeBudget) ||
    sizeBudget < 1 ||
    sizeBudget > 1000
  )
    problems.push("sizeBudget must be an integer from 1 to 1000 changed lines.");

  return problems.map((problem) => prefix + problem);
}

export function renderSubIssue(sections: SubIssueSections): string {
  return [
    `## Problem\n\n${sections.problem.trim()}`,
    `## Evidence\n\n${sections.evidence.trim()}`,
    `## Change\n\n${sections.change.map((line) => `- ${line.trim()}`).join("\n")}`,
    `## Hard cases\n\n${sections.hardCases.trim()}`,
    `## Leave alone\n\n${sections.leaveAlone.trim()}`,
    `- Size budget: under ${sections.sizeBudget} changed lines.`,
  ].join("\n\n");
}

/** The sections `parseSubIssue` reads back from a description. Absent ones were not found. */
export type ParsedSubIssue = Partial<Omit<SubIssueSections, "title" | "acceptance">> & {
  /** Text outside the known sections, such as a description written by another tool. */
  other?: string;
};

const SECTION_KEYS: Record<string, "problem" | "evidence" | "change" | "hardCases" | "leaveAlone"> =
  {
    problem: "problem",
    evidence: "evidence",
    change: "change",
    "hard cases": "hardCases",
    "leave alone": "leaveAlone",
  };

const SIZE_LINE = /^- Size budget: under (\d+) changed lines\.$/;

/**
 * Read the sections `renderSubIssue` wrote back out of a stored description. A section that is
 * missing stays absent; text under an unknown heading or before the first heading is `other`.
 */
export function parseSubIssue(description: string): ParsedSubIssue {
  const parsed: ParsedSubIssue = {};
  const other: string[] = [];
  let key: (typeof SECTION_KEYS)[string] | null = null;
  let lines: string[] = [];
  const flush = () => {
    const body = lines.join("\n").trim();
    lines = [];
    if (body === "") return;
    if (key === null) other.push(body);
    else if (key === "change") {
      const items = body
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line !== "")
        .map((line) => line.replace(/^- /, ""));
      parsed.change = [...(parsed.change ?? []), ...items];
    } else parsed[key] = parsed[key] ? `${parsed[key]}\n\n${body}` : body;
  };
  for (const line of description.split("\n")) {
    const size = SIZE_LINE.exec(line.trim());
    if (size) {
      parsed.sizeBudget = Number(size[1]);
      continue;
    }
    const heading = /^##\s+(.+?)\s*$/.exec(line);
    if (heading) {
      flush();
      const known = SECTION_KEYS[heading[1]!.toLowerCase()];
      key = known ?? null;
      if (!known) lines.push(line);
      continue;
    }
    lines.push(line);
  }
  flush();
  if (other.length) parsed.other = other.join("\n\n");
  return parsed;
}

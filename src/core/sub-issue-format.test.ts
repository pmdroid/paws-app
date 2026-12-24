import { expect, test } from "bun:test";
import { checkSubIssueSections, parseSubIssue, renderSubIssue, type SubIssueSections } from ".";

const draft: SubIssueSections = {
  title: "Add the probe",
  problem: "Probe coverage is missing.",
  evidence: "No test exercises a timeout.",
  change: ["decided: Add a timeout probe.", "Use the existing fixture."],
  hardCases: "n/a, because the probe uses a fake timer.",
  acceptance: ["The probe reports timeouts."],
  leaveAlone: "The normal probe path.",
  sizeBudget: 1000,
};

test("a complete draft passes and an incomplete draft lists every problem", () => {
  expect(checkSubIssueSections(draft, 0)).toEqual([]);
  expect(
    checkSubIssueSections(
      {
        ...draft,
        title: "Fixing the probe",
        change: ["Add a probe"],
        hardCases: " ",
        sizeBudget: 1500,
      },
      1,
    ),
  ).toEqual([
    "Sub-issue 2: title must be one line of at most 255 characters and start with an imperative verb.",
    "Sub-issue 2: hardCases must be non-empty text.",
    "Sub-issue 2: change must include a line starting with `decided:`.",
    "Sub-issue 2: sizeBudget must be an integer from 1 to 1000 changed lines.",
  ]);
});

test("titles follow the imperative-first rule", () => {
  for (const title of ["Add a probe", "Probe the service", "Keep the fixture", "Show the results"])
    expect(checkSubIssueSections({ ...draft, title }, 0)).toEqual([]);
  for (const title of [
    "Fixing the probe",
    "Added a probe",
    "Bug: probe",
    "[WIP] Add a probe",
    "fix(x): add a probe",
    "Feature probe",
    "Add\na probe",
    `Add ${"x".repeat(252)}`,
  ])
    expect(checkSubIssueSections({ ...draft, title }, 0)).toEqual([
      expect.stringContaining("Sub-issue 1: title"),
    ]);
});

test("the rendered description ends with the size budget", () => {
  expect(renderSubIssue(draft)).toBe(
    "## Problem\n\nProbe coverage is missing.\n\n" +
      "## Evidence\n\nNo test exercises a timeout.\n\n" +
      "## Change\n\n- decided: Add a timeout probe.\n- Use the existing fixture.\n\n" +
      "## Hard cases\n\nn/a, because the probe uses a fake timer.\n\n" +
      "## Leave alone\n\nThe normal probe path.\n\n- Size budget: under 1000 changed lines.",
  );
});

test("a rendered description parses back into its sections", () => {
  const { title: _, acceptance: __, ...sections } = draft;
  expect(parseSubIssue(renderSubIssue(draft))).toEqual(sections);
});

test("a description with missing or unknown sections keeps only what it holds", () => {
  expect(parseSubIssue("Intro line.\n\n## Problem\n\nIt breaks.\n\n## Notes\n\nSee logs.")).toEqual(
    { problem: "It breaks.", other: "Intro line.\n\n## Notes\n\nSee logs." },
  );
  expect(parseSubIssue("")).toEqual({});
});

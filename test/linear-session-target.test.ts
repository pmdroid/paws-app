import { expect, test } from "bun:test";
import { parseLinearSessionTarget } from "../packages/plugin-linear/src/linear/session-target";

const COMMENT = "bac3f259-220f-4671-a193-42c764c92f23";
const ISSUE = "https://linear.app/acme/issue/eng-123/sort-widgets";

test.each([
  ["eng-123", { kind: "issue", id: "ENG-123" }],
  [` ${ISSUE} `, { kind: "issue", id: "ENG-123" }],
  [COMMENT, { kind: "issue", id: COMMENT }],
  [`${ISSUE}#comment-${COMMENT}`, { kind: "comment", id: COMMENT }],
])("reads %s", (input, target) => {
  expect(parseLinearSessionTarget(input)).toEqual(target as never);
});

test.each([
  ["not an issue", "Enter an issue identifier or a Linear issue or comment link."],
  ["https://linear.app.attacker.test/acme/issue/ENG-1", "Use a link from linear.app."],
  ["http://linear.app/acme/issue/ENG-1", "Use a link from linear.app."],
  ["https://user:word@linear.app/acme/issue/ENG-1", "Use a link from linear.app."],
  [`${ISSUE}#unrelated`, "Copy the link to the root comment thread."],
  [
    "https://linear.app/acme/project/widgets",
    "Use a Linear issue link or copy the link to a root comment thread.",
  ],
])("refuses %s", (input, refused) => {
  expect(parseLinearSessionTarget(input)).toEqual({ refused });
});

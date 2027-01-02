import { expect, test } from "bun:test";
import { fullStatusFixture, issueResource } from "../../test/fixtures";
import { itemLinkTarget } from "./question-link";

const loaded = () => {
  const detail = issueResource(fullStatusFixture(), "ENG-101");
  return { ...detail, issue: { ...detail.issue, workItemId: "01ITEM" } };
};

test("a link with the id of the work leads to the page under its key", () => {
  expect(itemLinkTarget({ view: "issues", id: "01ITEM" }, loaded())).toBe("ENG-101");
});

test("the first key of work leads to the page under the key of its issue", () => {
  expect(itemLinkTarget({ view: "issues", id: "PAWS-7" }, loaded())).toBe("ENG-101");
});

test.each([
  ["its key", { view: "issues", id: "ENG-101" }],
  ["the list", { view: "issues", id: null }],
  ["another page", { view: "overview" }],
] as const)("%s leads nowhere else", (_name, route) => {
  expect(itemLinkTarget(route, loaded())).toBeNull();
});

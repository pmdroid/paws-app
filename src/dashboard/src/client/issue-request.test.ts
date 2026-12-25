import { expect, test } from "bun:test";
import { requestSection } from "./issue-detail";

test("an item with no request text renders nothing", () => {
  expect(requestSection(undefined)).toBe("");
});

test("the request shows its description and acceptance criteria as escaped text", () => {
  const html = requestSection({
    description: "Fix <b>login</b>\nsecond line",
    acceptanceCriteria: "Signs in",
  });
  expect(html).toContain('id="issue-request"');
  expect(html).toContain("Fix &lt;b&gt;login&lt;/b&gt;\nsecond line");
  expect(html).toContain("Acceptance criteria");
  expect(html).toContain("Signs in");
});

test("a request without acceptance criteria leaves that heading out", () => {
  const html = requestSection({ description: "Only this", acceptanceCriteria: null });
  expect(html).toContain("Only this");
  expect(html).not.toContain("Acceptance criteria");
});

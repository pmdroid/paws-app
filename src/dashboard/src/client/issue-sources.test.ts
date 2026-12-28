import { expect, test } from "bun:test";
import { renderIssueSources, type IssueSource } from "./issue-sources";

const tracker: IssueSource = {
  source: "acme-tracker",
  label: "Acme Tracker",
  state: "connected",
  account: { id: "acme", name: "Acme" },
  problem: null,
};

test("Integrations shows each tracker's state and leads to its own page, without a form", () => {
  const html = renderIssueSources([
    tracker,
    { ...tracker, source: "orbit", label: "Orbit", problem: "The token was <revoked>." },
    { ...tracker, source: "fern", label: "Fern", state: "disconnected", account: null },
  ]);
  for (const name of ["acme-tracker", "orbit", "fern"])
    expect(html).toContain(`/workspace/plugins/issue-provider/${name}"`);
  expect(html).toContain("Connected · Acme");
  expect(html).toContain("Not taking new work · Acme");
  expect(html).toContain("The token was &lt;revoked&gt;.");
  expect(html).toContain("Not connected");
  expect(html).not.toMatch(/<(form|input|button)/);
  expect(renderIssueSources([])).toBe("");
});

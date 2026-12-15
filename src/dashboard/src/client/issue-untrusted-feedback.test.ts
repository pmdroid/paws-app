import { expect, test } from "bun:test";
import type { StatusUntrustedFeedback } from "../contract";
import { untrustedFeedbackSection } from "./issue-detail";

const NOW = "2026-12-15T12:00:00.000Z";

function entry(overrides: Partial<StatusUntrustedFeedback> = {}): StatusUntrustedFeedback {
  return {
    kind: "review",
    authorLogin: "outsider",
    linked: false,
    permission: null,
    url: "https://github.com/acme/one/pull/7#pullrequestreview-1",
    body: "Please rename this.",
    createdAt: "2026-12-15T11:00:00.000Z",
    ...overrides,
  };
}

test("no feedback renders nothing", () => {
  expect(untrustedFeedbackSection(undefined, NOW)).toBe("");
  expect(untrustedFeedbackSection([], NOW)).toBe("");
});

test("each entry names its author, kind, time, reason and GitHub link", () => {
  const html = untrustedFeedbackSection(
    [
      entry(),
      entry({ kind: "issue_comment", authorLogin: "member", linked: true, permission: "read" }),
    ],
    NOW,
  );
  expect(html).toContain('<h2 id="untrusted-feedback-heading">Feedback not sent to the agent</h2>');
  expect(html).toContain("<b>outsider</b>");
  expect(html).toContain("Review · 1h ago · Not a Paws member");
  expect(html).toContain("Comment · 1h ago · Can't push to the repository");
  expect(html).toContain('href="https://github.com/acme/one/pull/7#pullrequestreview-1"');
  expect(html).toContain("To send it to the agent, reply in the Linear session.");
  expect(html).not.toContain("<button");
});

test("the body renders as text, never as HTML", () => {
  const html = untrustedFeedbackSection(
    [
      entry({
        body: '<img src=x onerror="alert(1)"><script>x</script>',
        url: "javascript:alert(1)",
      }),
    ],
    NOW,
  );
  expect(html).not.toContain("<img");
  expect(html).not.toContain("<script>");
  expect(html).toContain("&lt;img src=x");
  expect(html).not.toContain("javascript:");
});

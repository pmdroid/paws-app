import { expect, test } from "bun:test";
import { formatStoredPullRequestCloseout } from "../closeout";
import { createFakePullRequestArtifacts, publishedPullRequestBody } from "../github";
import {
  closeoutEvidence,
  publishCloseoutArtifact,
  type CloseoutReport,
} from "./pull-request-artifact";

const SUMMARY =
  "Closeout: accepted\nTask: task\nBase: 0a1b2c3d\nHead: 474f2d1b\nFix attempts: 0\nEvaluations: 1\nExit: 0\nItems:\n- test (command): passed — 12 tests passed";

const REPORT: CloseoutReport = {
  closeout: formatStoredPullRequestCloseout(SUMMARY, "Risk: normal"),
  visualReview: "Visual review approved by Ada Reviewer.",
  screenshots:
    "![shot-1.png](<https://github.com/acme/monorepo/raw/refs/paws/evidence/shot-1.png>)",
  credit: "Credit: reviewed by @ada",
  findings: "**Open findings**\n\n- P2 src/export.ts: export drops a header row",
};

function setup(linked = false) {
  const artifacts = createFakePullRequestArtifacts();
  const patches: { title: string; body: string }[] = [];
  const journal: string[] = [];
  const comment = { id: 8, body: "" };
  const publish = (head: string) => {
    comment.body ||= `full report\n\n<!-- paws:published:${head} -->`;
    return publishCloseoutArtifact({
      pull: {
        tokenProvider: { mode: "token", tokenFor: async () => "fake-token" },
        client: {
          async request(request) {
            const answered = artifacts.respond(request);
            if (answered) return answered;
            if (request.method === "PATCH" && request.path === "/repos/acme/monorepo/pulls/12") {
              patches.push(request.body as { title: string; body: string });
              return { status: 200, body: {} };
            }
            if (request.method === "GET" && request.path.includes("/issues/12/comments"))
              return { status: 200, body: [{ id: 7, body: "Looks good" }, { ...comment }] };
            comment.body = (request.body as { body: string }).body;
            return { status: 200, body: {} };
          },
        },
        owner: "acme",
        repo: "monorepo",
        number: 12,
      },
      itemId: "item",
      issue: "DEP-686",
      head,
      title: "Export rows",
      description: "What/why",
      linked,
      report: REPORT,
      shown: closeoutEvidence(REPORT),
      journal: (line) => journal.push(line),
    });
  };
  return { artifacts, patches, journal, comment, publish };
}

const URL = "https://github.com/acme/monorepo/pull/12/artifacts/Paws%20Closeout";
const SHORT = [
  `${REPORT.closeout.split("\n")[0]} · [Closeout report](<${URL}>)`,
  REPORT.credit,
  REPORT.findings,
].join("\n\n");

test("a published artifact carries the checks and screenshots, and the description keeps the headline, link and findings", async () => {
  const f = setup();
  expect(await f.publish("a".repeat(40))).toBe(SHORT);
  expect(f.artifacts.artifacts.map((each) => [each.name, each.body])).toEqual([
    [
      "Paws Closeout",
      [REPORT.closeout, REPORT.visualReview, REPORT.screenshots, REPORT.findings].join("\n\n"),
    ],
  ]);
  expect(f.artifacts.artifacts[0]!.body).toContain("| test | 12 tests passed |");
  const body = publishedPullRequestBody({
    issue: "DEP-686",
    description: "What/why",
    evidence: SHORT,
  });
  expect(f.patches).toEqual([{ title: "Export rows", body }]);
  expect(f.journal).toEqual([]);
});

test("two heads update one artifact with the same link, and a refused third keeps the full report", async () => {
  const f = setup();
  const first = await f.publish("a".repeat(40));
  expect(await f.publish("b".repeat(40))).toBe(first);
  expect(
    f.artifacts.requests.map((request) => (request.body as { commit_oid: string }).commit_oid),
  ).toEqual(["a".repeat(40), "b".repeat(40)]);
  expect(f.artifacts.artifacts).toHaveLength(1);
  f.artifacts.answer = { status: 403, message: "Resource not accessible by integration" };
  expect(await f.publish("c".repeat(40))).toBe(closeoutEvidence(REPORT));
  expect(f.patches).toHaveLength(2);
  expect(f.journal).toEqual([expect.stringContaining("orchestrator.pullRequestArtifact")]);
});

test("a linked pull request gets the short result in Paws' comment, and a later refusal restores the full report", async () => {
  const f = setup(true);
  const head = "c".repeat(40);
  const comment = (evidence: string) =>
    `${publishedPullRequestBody({ issue: "DEP-686", description: "What/why", evidence }).trim()}\n\n<!-- paws:published:${head} -->`;
  expect(await f.publish(head)).toBe(SHORT);
  expect(f.patches).toEqual([]);
  expect(f.comment.body).toBe(comment(SHORT));
  f.artifacts.answer = { status: 403 };
  expect(await f.publish(head)).toBe(closeoutEvidence(REPORT));
  expect(f.comment.body).toBe(comment(closeoutEvidence(REPORT)));
  expect(f.journal).toHaveLength(1);
});

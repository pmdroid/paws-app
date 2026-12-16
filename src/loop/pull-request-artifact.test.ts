import { expect, test } from "bun:test";
import { formatStoredPullRequestCloseout } from "../closeout";
import { createFakePullRequestArtifacts, publishedPullRequestBody } from "../github";
import {
  closeoutEvidence,
  publishCloseoutArtifact,
  type CloseoutReport,
} from "./pull-request-artifact";

const SUMMARY = [
  "Closeout: accepted",
  "Task: task",
  "Base: 0a1b2c3d",
  "Head: 474f2d1b",
  "Fix attempts: 0",
  "Evaluations: 1",
  "Exit: 0",
  "Items:",
  "- lint (command): passed — oxlint found nothing",
  "- test (command): passed — 12 tests passed",
].join("\n");

const REPORT: CloseoutReport = {
  closeout: formatStoredPullRequestCloseout(SUMMARY, "Risk: normal"),
  visualReview: "Visual review approved by Ada Reviewer.",
  screenshots:
    "![shot-1.png](<https://github.com/acme/monorepo/raw/refs/paws/evidence/shot-1.png>)",
  credit: "Credit: reviewed by @ada",
  findings: "**Open findings**\n\n- P2 src/export.ts: export drops a header row",
};

function setup(answer: { status: number; message?: string } | null = null, linked = false) {
  const artifacts = createFakePullRequestArtifacts();
  artifacts.answer = answer;
  const patches: { title: string; body: string }[] = [];
  const journal: string[] = [];
  const edits: { path: string; body: string }[] = [];
  const publish = (head: string, shown = closeoutEvidence(REPORT)) =>
    publishCloseoutArtifact({
      pull: {
        tokenProvider: { mode: "token", tokenFor: async () => "fake-token" },
        client: {
          async request(request) {
            const answered = artifacts.respond(request);
            if (answered) return answered;
            if (request.method === "PATCH" && request.path === "/repos/acme/monorepo/pulls/12") {
              patches.push(request.body as { title: string; body: string });
              return { status: 200, body: { number: 12 } };
            }
            if (request.method === "GET" && request.path.includes("/issues/12/comments"))
              return {
                status: 200,
                body: [
                  { id: 7, body: "Looks good" },
                  { id: 8, body: `full report\n\n<!-- paws:published:${head} -->` },
                ],
              };
            if (request.method === "PATCH" && request.path.includes("/issues/comments/")) {
              edits.push({ path: request.path, body: (request.body as { body: string }).body });
              return { status: 200, body: {} };
            }
            return { status: 404, body: {} };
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
      shown,
      journal: (line) => journal.push(line),
    });
  return { artifacts, patches, journal, edits, publish };
}

test("a published artifact carries the checks and screenshots, and the description keeps the headline, link and findings", async () => {
  const f = setup();
  expect(REPORT.closeout).toContain("| lint |");
  const evidence = await f.publish("a".repeat(40));
  const url = "https://github.com/acme/monorepo/pull/12/artifacts/Paws%20Closeout";
  expect(f.artifacts.artifacts).toHaveLength(1);
  const artifact = f.artifacts.artifacts[0]!;
  expect(artifact.name).toBe("Paws Closeout");
  expect(artifact.body).toBe(
    [REPORT.closeout, REPORT.visualReview, REPORT.screenshots, REPORT.findings].join("\n\n"),
  );
  expect(artifact.body).toContain("| test | 12 tests passed |");
  expect(artifact.body).toContain(REPORT.screenshots);
  expect(evidence).toBe(
    [
      `${REPORT.closeout.split("\n")[0]} · [Closeout report](<${url}>)`,
      REPORT.credit,
      REPORT.findings,
    ].join("\n\n"),
  );
  expect(evidence.startsWith("**Closeout: accepted** at `474f2d1b`")).toBe(true);
  expect(evidence).not.toContain("| lint |");
  expect(evidence).not.toContain(REPORT.screenshots);
  expect(evidence).not.toContain(REPORT.visualReview);
  expect(f.patches).toEqual([
    {
      title: "Export rows",
      body: publishedPullRequestBody({ issue: "DEP-686", description: "What/why", evidence }),
    },
  ]);
  expect(f.journal).toEqual([]);
});

test("a refused artifact keeps the full report in the description and writes one journal line", async () => {
  const f = setup({ status: 403, message: "Resource not accessible by integration" });
  const shown = closeoutEvidence(REPORT);
  expect(await f.publish("a".repeat(40))).toBe(shown);
  expect(f.artifacts.requests).toHaveLength(1);
  expect(f.patches).toEqual([]);
  expect(f.journal).toHaveLength(1);
  expect(f.journal[0]).toContain("orchestrator.pullRequestArtifact");
});

test("two heads update the same artifact name at each head and keep the same link", async () => {
  const f = setup();
  const first = await f.publish("a".repeat(40));
  const second = await f.publish("b".repeat(40));
  expect(
    f.artifacts.requests.map((request) => [
      request.method,
      request.path,
      (request.body as { commit_oid: string }).commit_oid,
    ]),
  ).toEqual([
    ["PUT", "/repos/acme/monorepo/pulls/12/artifacts/Paws%20Closeout", "a".repeat(40)],
    ["PUT", "/repos/acme/monorepo/pulls/12/artifacts/Paws%20Closeout", "b".repeat(40)],
  ]);
  expect(f.artifacts.artifacts).toHaveLength(1);
  expect(second).toBe(first);
});

test("an opened-by line added to the credit paragraph stays in the short description", async () => {
  const f = setup();
  const shown = closeoutEvidence({
    ...REPORT,
    credit: `${REPORT.credit}\nOpened by @ada, who delegated it.`,
  });
  const evidence = await f.publish("a".repeat(40), shown);
  expect(evidence).toContain(`${REPORT.credit}\nOpened by @ada, who delegated it.`);
  expect(evidence).not.toContain("| lint |");
});

test("a linked pull request keeps its description and gets the short result in Paws' publication comment", async () => {
  const f = setup(null, true);
  const head = "c".repeat(40);
  const evidence = await f.publish(head);
  expect(f.artifacts.artifacts).toHaveLength(1);
  expect(f.patches).toEqual([]);
  expect(f.edits).toEqual([
    {
      path: "/repos/acme/monorepo/issues/comments/8",
      body: `${publishedPullRequestBody({ issue: "DEP-686", description: "What/why", evidence }).trim()}\n\n<!-- paws:published:${head} -->`,
    },
  ]);
  expect(evidence).toContain("[Closeout report]");
});

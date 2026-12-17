import { expect, test } from "bun:test";
import { formatStoredPullRequestCloseout } from "../closeout";
import {
  createFakePullRequestArtifactAttachments,
  createFakePullRequestArtifacts,
  publishedPullRequestBody,
} from "../github";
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

function setup(
  linked = false,
  attachments?: Parameters<typeof publishCloseoutArtifact>[0]["attachments"],
) {
  const artifacts = createFakePullRequestArtifacts();
  const uploads = createFakePullRequestArtifactAttachments();
  const repositoryReads: string[] = [];
  const patches: { title: string; body: string }[] = [];
  const journal: string[] = [];
  const comments = [{ id: 0, body: "Looks good" }];
  const publish = (head: string) => {
    const marker = `<!-- paws:published:${head} -->`;
    if (!comments.some((each) => each.body.includes(marker)))
      comments.push({ id: comments.length, body: `full report\n\n${marker}` });
    return publishCloseoutArtifact({
      pull: {
        tokenProvider: { mode: "token", tokenFor: async () => "fake-token" },
        client: {
          async request(request) {
            const answered = artifacts.respond(request) ?? uploads.respond(request);
            if (answered) return answered;
            if (request.method === "GET" && request.path === "/repos/acme/monorepo") {
              repositoryReads.push(request.path);
              return { status: 200, body: { id: 4242 } };
            }
            if (request.method === "PATCH" && request.path === "/repos/acme/monorepo/pulls/12") {
              patches.push(request.body as { title: string; body: string });
              return { status: 200, body: {} };
            }
            if (request.method === "GET" && request.path.includes("/issues/12/comments"))
              return { status: 200, body: comments.map((each) => ({ ...each })) };
            comments[Number(request.path.split("/").pop())]!.body = (
              request.body as { body: string }
            ).body;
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
      ...(attachments ? { attachments } : {}),
      shown: closeoutEvidence(REPORT),
      journal: (line) => journal.push(line),
    });
  };
  return { artifacts, uploads, repositoryReads, patches, journal, comments, publish };
}

const URL = "https://github.com/acme/monorepo/pull/12/artifacts/1";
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

test("a linked pull request keeps one linked report comment, and a later refusal restores the full report", async () => {
  const f = setup(true);
  const comment = (evidence: string, head: string) =>
    `${publishedPullRequestBody({ issue: "DEP-686", description: "What/why", evidence }).trim()}\n\n<!-- paws:published:${head} -->`;
  expect(await f.publish("c".repeat(40))).toBe(SHORT);
  expect(await f.publish("d".repeat(40))).toBe(SHORT);
  expect(f.patches).toEqual([]);
  const superseded = SHORT.replace(
    `[Closeout report](<${URL}>)`,
    "superseded by a later Closeout report",
  );
  expect(f.comments[1]!.body).toBe(comment(superseded, "c".repeat(40)));
  expect(f.comments[2]!.body).toBe(comment(SHORT, "d".repeat(40)));
  f.artifacts.answer = { status: 403 };
  expect(await f.publish("d".repeat(40))).toBe(closeoutEvidence(REPORT));
  expect(f.comments[2]!.body).toBe(comment(closeoutEvidence(REPORT), "d".repeat(40)));
  expect(f.journal).toHaveLength(1);
});

test("attached screenshots replace the committed links in the artifact only, reading the repository id once", async () => {
  const f = setup(false, async (attach) => {
    const png = { contentType: "image/png", bytes: new Uint8Array([1]) };
    const first = await attach({ name: "a.png", ...png });
    return `## Screenshots\n\n![a](${first})\n\n![b](${await attach({ name: "b.png", ...png })})`;
  });
  expect(await f.publish("a".repeat(40))).toBe(SHORT);
  expect(f.repositoryReads).toHaveLength(1);
  expect(f.uploads.grants.map((grant) => grant.path)).toEqual([
    "/repositories/4242/pulls/12/artifacts/attachment-uploads",
    "/repositories/4242/pulls/12/artifacts/attachment-uploads",
  ]);
  const body = f.artifacts.artifacts[0]!.body;
  expect(body).toContain("![a](https://github.com/user-attachments/assets/1)");
  expect(body).toContain("![b](https://github.com/user-attachments/assets/2)");
  expect(body).not.toContain(REPORT.screenshots);
  expect(f.patches).toEqual([
    {
      title: "Export rows",
      body: publishedPullRequestBody({
        issue: "DEP-686",
        description: "What/why",
        evidence: SHORT,
      }),
    },
  ]);
});

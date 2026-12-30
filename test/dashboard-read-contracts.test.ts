import { expect, test } from "bun:test";
import {
  dashboardContracts,
  fakeStatusProvider,
  handleStatusRequest,
  type StatusProvider,
} from "../src/dashboard";

const at = "2026-01-01T00:00:00Z";
const head = { source: "live", generatedAt: at } as const;
const project = { name: "Docs", team: "Docs", repo: "demo", workspace: null };
const itemId = "PAWS-1";
const question = {
  id: "question",
  itemId,
  runId: "run",
  title: "Proceed?",
  body: "Confirm",
  context: "A review",
  kind: "decision" as const,
  urgency: "blocking" as const,
  options: ["Yes", "No"],
  recommendedOption: 0,
  askedAt: at,
  claimedBy: "Ada",
  links: [{ label: "Review", href: "/review" }],
  answerable: true,
  issue: { id: itemId, title: "Review", agent: "agent" },
  linkAsk: {
    kind: "rounds" as const,
    head: "abc",
    title: "Proceed?",
    detail: "Review",
    link: "/review",
    bypass: {
      policyDigest: "digest",
      passed: ["lint"],
      checks: [{ id: "test", kind: "command", state: "failed", attempt: 1, finding: "Retry" }],
    },
    rounds: {
      rounds: [{ head: "abc", findings: 1, lines: 3, files: 1 }],
      open: [{ severity: "high", location: "test:1", bugClass: "type", sentence: "Invalid type" }],
      bugClass: "type",
      limit: 2,
      split: true,
      recommendSplit: "Split",
    },
    risk: {
      paths: ["file"],
      since: "abc",
      summary: "Review",
      findings: [{ id: "1", finding: "Risk" }],
    },
    spend: {
      spentUsd: 10,
      budgetUsd: 20,
      stepUsd: 5,
      runs: 1,
      diff: { lines: 3, files: 1 },
      split: true,
      turns: { count: 1, limit: 3, step: 1 },
      underBudget: true,
    },
    decisions: ["split" as const, "continue" as const],
  },
};
const evidence = {
  id: "01JEV1DENCE0000000000000AB",
  itemId,
  runId: "run",
  checkId: "check",
  attempt: 1,
  kind: "image" as const,
  mediaType: "image/png",
  displayName: "proof.png",
  sizeBytes: 12,
  headCommit: "abc",
  publishedAt: at,
  publisher: "agent",
  verdict: "accepted" as const,
};
const questions = { ...head, questions: [question] };
const questionDetail = { ...head, question };
const list = { ...head, project, evidence: [evidence] };
const metadata = {
  ...head,
  project,
  evidence,
  related: [{ ...evidence, id: "01JEV1DENCE0000000000000AC" }],
};
const output = { stdout: "stdout\n", stderr: "stderr\n", findings: "Finding", detail: "Detail" };
const provider: StatusProvider = {
  ...fakeStatusProvider(),
  questions: () => questions,
  question: (id) => (id === question.id ? questionDetail : null),
  evidence: () => list,
  evidenceMetadata: (id) => (id === evidence.id ? metadata : null),
  checkLog: ({ checkId }) => (checkId === "test" ? output : null),
};
const get = async (path: string, headers?: Record<string, string>, source = provider) =>
  (await handleStatusRequest(new Request("https://paws.test" + path, { headers }), {
    provider: source,
  }))!;

for (const [path, body] of [
  ["/api/questions", questions],
  ["/api/questions/question", questionDetail],
  ["/api/evidence", list],
  [`/api/evidence/${evidence.id}/metadata`, metadata],
] as const)
  test(`${path} retains the complete resource and its conditional request headers`, async () => {
    const response = await get(path);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(body);
    const tag = response.headers.get("etag");
    expect(tag).toBeTruthy();
    expect((await get(path, { "If-None-Match": tag! })).status).toBe(304);
  });

const log = "/api/issues/PAWS-1/attempts/2/checks/test/log";
test("check logs retain findings, output, details and the full log link", async () => {
  const response = await get(log);
  expect(await response.json()).toEqual({
    ...output,
    generatedAt: expect.any(String),
    truncated: false,
    fullPath: null,
  });
  const long = { ...output, stdout: "x".repeat(70_000) };
  const large = { ...provider, checkLog: () => long };
  const tail = await get(log, {}, large);
  expect(await tail.json()).toMatchObject({
    stdout: "x".repeat(65_536),
    truncated: true,
    fullPath: log + "?full=1",
  });
  const full = await get(log + "?full=1", {}, large);
  expect(await full.json()).toMatchObject({ ...long, truncated: false, fullPath: null });
});

test("missing and invalid resources keep their status and error", async () => {
  for (const path of [
    "/api/questions/missing",
    "/api/evidence/bad/metadata",
    log.replace("test", "missing"),
  ]) {
    const response = await get(path);
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "Not found" });
  }
  const missing = await get(
    "/api/evidence",
    {},
    {
      evidence() {
        throw new Error("unavailable");
      },
    },
  );
  expect(missing.status).toBe(500);
  expect(await missing.json()).toEqual({ error: "status unavailable" });
});

test("invalid nested question, evidence and log values fail their schemas", () => {
  const { questions: questionList, evidenceMetadata, checkLog } = dashboardContracts;
  expect(
    questionList.responses[200].safeParse({
      ...head,
      questions: [{ ...question, linkAsk: { ...question.linkAsk, decisions: ["unknown"] } }],
    }).success,
  ).toBe(false);
  expect(
    evidenceMetadata.responses[200].safeParse({
      ...metadata,
      related: [{ ...evidence, verdict: "unknown" }],
    }).success,
  ).toBe(false);
  expect(
    checkLog.responses[200].safeParse({ ...output, generatedAt: at, truncated: true, fullPath: 42 })
      .success,
  ).toBe(false);
});

import {
  fullStatusFixture,
  issueList,
  issueResource,
  mergeQueueOf,
  overviewOf,
  questionCardFixture,
} from "../test/fixtures";
import { describe, expect, test } from "bun:test";
import {
  parseIssueDetailResponse,
  parseIssueListResponse,
  parseMergeQueueResponse,
  parseOverviewResponse,
  parseQuestionDetailResponse,
  type StatusCurrentPhase,
  type StatusItemOrigin,
  type StatusItemStart,
} from "./contract";

describe("issue resource contract", () => {
  test("rejects a body that is missing the source", () => {
    const parsed = parseIssueListResponse({ generatedAt: new Date().toISOString() });
    expect(parsed.ok).toBe(false);
  });

  test("rejects the removed demo source", () => {
    expect(parseIssueListResponse({ ...issueList(fullStatusFixture()), source: "demo" }).ok).toBe(
      false,
    );
  });

  test("rejects a recommended option outside the list", () => {
    const full = fullStatusFixture();
    const detail = issueResource(full, full.questions[0]!.itemId);
    detail.questions[0]!.recommendedOption = 9;
    expect(parseIssueDetailResponse(detail).ok).toBe(false);
  });

  test("the list carries one row per item and no runs, Closeout or events", () => {
    const full = fullStatusFixture();
    const parsed = parseIssueListResponse(
      JSON.parse(
        JSON.stringify({ ...issueList(full), events: [{ at: full.generatedAt, text: "x" }] }),
      ),
    );
    if (!parsed.ok) throw new Error(parsed.error);
    expect(Object.keys(parsed.response).sort()).toEqual([
      "generatedAt",
      "issues",
      "project",
      "source",
    ]);
    for (const row of parsed.response.issues)
      expect(Object.keys(row).every((key) => !["timeline", "pr", "runId"].includes(key))).toBe(
        true,
      );
  });

  test("the list rejects a row without a known state", () => {
    const list = issueList(fullStatusFixture());
    (list.issues[0] as { state: string }).state = "green";
    expect(parseIssueListResponse(list).ok).toBe(false);
  });

  test("the issue detail keeps every attempt with its checks and findings", () => {
    const parsed = parseIssueDetailResponse(
      JSON.parse(JSON.stringify(issueResource(fullStatusFixture(), "ENG-100"))),
    );
    if (!parsed.ok) throw new Error(parsed.error);
    const verdict = parsed.response.verdicts[0]!;
    expect(verdict.attempts?.map((attempt) => attempt.number)).toEqual([1, 2, 3]);
    expect(verdict.maxAttempts).toBe(3);
    expect(verdict.checks.some((check) => check.command !== "")).toBe(true);
  });
});

test("the issue detail reads the merge phase and waiting checks", () => {
  const full = fullStatusFixture();
  const detail = issueResource(full, full.mergeQueue[0]!.itemId);
  detail.issue.mergePhase = "ci";
  const entry = detail.mergeQueue[0]!;
  entry.ciWait = { head: null, startedAt: null, checks: [], passed: 0, total: 0 };
  const parsed = parseIssueDetailResponse(detail);
  if (!parsed.ok) throw new Error(parsed.error);
  expect(parsed.response.issue.mergePhase).toBe("ci");
  expect(parsed.response.mergeQueue[0]?.ciWait).toEqual(entry.ciWait);
});

describe("current phase", () => {
  const phase: StatusCurrentPhase = {
    code: "closeout.test_slot_wait",
    text: "Waiting for a test slot on hetzner-01",
    kind: "waiting",
    since: "2026-10-09T21:24:00.000Z",
    lastSignalAt: null,
  };
  const withPhase = (value: unknown) => {
    const full = fullStatusFixture();
    (full.items[0] as { currentPhase?: unknown }).currentPhase = value;
    return full;
  };
  const readAll = (value: unknown) => {
    const full = withPhase(value);
    const id = full.items[0]!.id;
    const json = <T>(body: T): T => JSON.parse(JSON.stringify(body));
    const list = parseIssueListResponse(json(issueList(full)));
    const detail = parseIssueDetailResponse(json(issueResource(full, id)));
    const overview = parseOverviewResponse(json(overviewOf(full)));
    const merge = parseMergeQueueResponse(json(mergeQueueOf(full)));
    if (!list.ok || !detail.ok || !overview.ok || !merge.ok) throw new Error("parse failed");
    return [
      list.response.issues.find((row) => row.id === id)?.currentPhase,
      detail.response.issue.currentPhase,
      overview.response.issues.find((row) => row.id === id)?.currentPhase,
      merge.response.issues.find((row) => row.id === id)?.currentPhase,
    ];
  };

  test("round-trips through the list, detail, Overview and merge queue parsers", () => {
    expect(readAll(phase)).toEqual([phase, phase, phase, phase]);
    const later = { ...phase, code: "runner.new_step", since: null, lastSignalAt: phase.since };
    expect(readAll(later)).toEqual([later, later, later, later]);
  });

  test("omits the field for old providers and drops a malformed phase without failing", () => {
    expect(readAll(undefined)).toEqual([undefined, undefined, undefined, undefined]);
    for (const bad of [
      { ...phase, kind: "stalled" },
      { ...phase, since: "not a date" },
      { ...phase, lastSignalAt: 5 },
      { ...phase, text: " " },
      { ...phase, code: "x".repeat(81) },
      "waiting",
    ])
      expect(readAll(bad)).toEqual([undefined, undefined, undefined, undefined]);
  });

  test("keeps fields outside the public shape out of the parsed phase", () => {
    const [row] = readAll({ ...phase, holder: "PAS-9", runnerId: "secret" });
    expect(Object.keys(row!).sort()).toEqual(["code", "kind", "lastSignalAt", "since", "text"]);
  });
});

test("a spend ask asked before the first commit and without a public link decodes", () => {
  const linkAsk = {
    kind: "spend" as const,
    head: "",
    title: "Budget",
    detail: "Spent $60.",
    link: "",
  };
  const question = { ...questionCardFixture("q-1"), linkAsk };
  const generatedAt = new Date().toISOString();
  const parsed = parseQuestionDetailResponse({ source: "live", generatedAt, question });
  expect(parsed.ok && parsed.response.question.linkAsk).toEqual(linkAsk);
  const spend = { spentUsd: 60.25, budgetUsd: 60, stepUsd: 60, runs: 2, split: false };
  const withSpend = { ...question, linkAsk: { ...linkAsk, spend } };
  const read = parseQuestionDetailResponse({ source: "live", generatedAt, question: withSpend });
  expect(read.ok && read.response.question.linkAsk?.spend).toEqual(spend);
  const negative = { ...withSpend, linkAsk: { ...linkAsk, spend: { ...spend, spentUsd: -1 } } };
  expect(parseQuestionDetailResponse({ source: "live", generatedAt, question: negative }).ok).toBe(
    false,
  );
  const risk = { ...question, linkAsk: { ...linkAsk, kind: "risk" as const } };
  expect(parseQuestionDetailResponse({ source: "live", generatedAt, question: risk }).ok).toBe(
    false,
  );
});

describe("work origin", () => {
  const origin: StatusItemOrigin = {
    via: "mcp",
    proposedBy: "ada-gh",
    client: 'Claude <b onclick="x()">',
  };
  const requested: StatusItemStart = {
    state: "requested",
    requestedAt: "2026-12-21T10:00:00.000Z",
  };
  const started: StatusItemStart = {
    state: "started",
    owner: "bo-gh",
    startedAt: "2026-12-21T10:05:00.000Z",
  };
  const json = <T>(body: T): T => JSON.parse(JSON.stringify(body));
  const readBoth = (originValue: unknown, startValue: unknown) => {
    const full = fullStatusFixture();
    const item = full.items[0] as { origin?: unknown; start?: unknown };
    if (originValue !== undefined) item.origin = originValue;
    if (startValue !== undefined) item.start = startValue;
    const id = full.items[0]!.id;
    return {
      list: parseIssueListResponse(json(issueList(full))),
      detail: parseIssueDetailResponse(json(issueResource(full, id))),
      id,
    };
  };

  test("round-trips the origin through the list and the detail, and the start through the detail", () => {
    for (const start of [requested, started]) {
      const { list, detail, id } = readBoth(origin, start);
      if (!list.ok || !detail.ok) throw new Error("parse failed");
      expect(list.response.issues.find((row) => row.id === id)?.origin).toEqual(origin);
      expect(detail.response.issue.origin).toEqual(origin);
      expect(detail.response.issue.start).toEqual(start);
    }
  });

  test("leaves both fields out when the provider sends none", () => {
    const { list, detail, id } = readBoth(undefined, undefined);
    if (!list.ok || !detail.ok) throw new Error("parse failed");
    const row = list.response.issues.find((entry) => entry.id === id)!;
    expect("origin" in row).toBe(false);
    expect("origin" in detail.response.issue).toBe(false);
    expect("start" in detail.response.issue).toBe(false);
  });

  test("rejects an unknown way in, a missing client or a malformed start", () => {
    for (const bad of [
      { ...origin, via: "slack" },
      { ...origin, client: " " },
      { via: "mcp", client: "Claude" },
    ]) {
      const { list, detail } = readBoth(bad, undefined);
      expect(list.ok).toBe(false);
      expect(detail.ok).toBe(false);
    }
    for (const bad of [
      { state: "approved", requestedAt: requested.requestedAt },
      { state: "requested" },
      { state: "started", startedAt: started.startedAt },
      { state: "started", owner: "bo-gh", startedAt: "soon" },
    ])
      expect(readBoth(origin, bad).detail.ok).toBe(false);
  });

  test("keeps a connection id or token sent beside the origin out of the parsed origin", () => {
    const { detail } = readBoth({ ...origin, grantId: "01JGRANT", token: "secret" }, undefined);
    if (!detail.ok) throw new Error(detail.error);
    expect(Object.keys(detail.response.issue.origin!).sort()).toEqual([
      "client",
      "proposedBy",
      "via",
    ]);
  });
});

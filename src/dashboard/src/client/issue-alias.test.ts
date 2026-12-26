import { expect, test } from "bun:test";
import { questionCardFixture } from "../../test/fixtures";
import { issueAliasPath, issueAliasTarget } from "./issue-alias";

const link = { view: "alias", kind: "questions", id: "Q-1" } as const;
const body = {
  source: "live",
  generatedAt: "2026-11-02T09:00:00.000Z",
  question: questionCardFixture(link.id),
};

test("a question link resolves to the owning issue and its decision", () => {
  expect(issueAliasPath(link)).toBe("/api/questions/Q-1");
  expect(issueAliasTarget(link, body)).toEqual({ issueId: "PAS-1", hash: "#issue-questions" });
  const linkAsk = {
    kind: "rounds",
    head: "b".repeat(40),
    title: "Stopped",
    detail: "",
    link: "https://paws.example/dashboard/issues/PAS-1#review-rounds",
  };
  expect(issueAliasTarget(link, { ...body, question: { ...body.question, linkAsk } })).toEqual({
    issueId: "PAS-1",
    hash: "#review-rounds",
  });
});

test("a mismatched question or issue cannot redirect the reader", () => {
  expect(() => issueAliasTarget({ ...link, id: "Q-2" }, body)).toThrow("another question");
  expect(() =>
    issueAliasTarget(link, { ...body, question: { ...body.question, itemId: "PAS-2" } }),
  ).toThrow("itemId");
});

test("existing aliases still resolve to the issue without replacing its fragment", () => {
  const run = { view: "alias", kind: "runs", id: "r-1" } as const;
  expect(issueAliasPath(run)).toBe("/api/aliases/runs/r-1");
  expect(issueAliasTarget(run, { issueId: "PAS-1" })).toEqual({ issueId: "PAS-1" });
});

import { expect, test } from "bun:test";
import { z } from "zod";
import { httpContracts } from "../scripts/http-contracts";
import { WorkControlReceiptSchema } from "../src/outside-requests/contract";
import { runnerList, runnerState } from "../src/runner-control/runner-list";

/* Why: The lists are shared with the database, which stores some words that a page never gets. */
const WORDS: Record<string, readonly string[]> = {
  "VM shown on an issue": ["creating", "awake", "asleep", "unknown", "deleting", "failed"],
  "VM attempt": ["creating", "awake", "asleep", "unknown", "deleting", "deleted", "failed"],
  "VM provider check": ["working", "limited", "rejected", "unreachable"],
  "issue source": ["disconnected", "connecting", "connected"],
  "rule file change": ["requested", "applied", "refused"],
  "outside request": ["requested", "queued", "applied", "refused"],
  "plugin package source": ["npm", "file", "clone"],
  "work schedule": ["active", "paused", "ended"],
  "CI run": ["candidate", "pull_request"],
  "item event": ["transition", "restart", "ask"],
  "evidence upload": ["waiting", "sending", "confirmed", "failed", "unsupported", "uncertain"],
  "issue split": ["asked", "approved", "auto", "rejected", "edited"],
  "session activity": ["thought", "action", "response", "error"],
  "untrusted feedback": ["review", "review_comment", "issue_comment", "review_reply"],
  "link ask": ["bypass", "screenshots", "risk", "question", "rounds", "rule", "spend"],
  runner: ["active", "paused", "draining", "revoked"],
  "runner agent": ["current", "installing", "failed"],
  "runner runtime": ["installed", "failed"],
};

const same = (words: readonly string[]) => [...words].sort().join();

function lists(value: unknown, found = new Set<string>()): Set<string> {
  if (value === null || typeof value !== "object") return found;
  if (Array.isArray((value as { enum?: unknown }).enum))
    found.add(same((value as { enum: string[] }).enum));
  for (const inner of Object.values(value)) lists(inner, found);
  return found;
}

test("the web pages get exactly the state words they got before", async () => {
  const schemas: unknown[] = [runnerState, runnerList, WorkControlReceiptSchema];
  const collect = (value: unknown) => {
    if (value === null || typeof value !== "object") return;
    if (value instanceof z.ZodType) schemas.push(value);
    else Object.values(value).forEach(collect);
  };
  collect(await httpContracts());
  const shown = new Set<string>();
  for (const schema of schemas)
    lists(z.toJSONSchema(schema as z.ZodType, { unrepresentable: "any", io: "input" }), shown);
  expect(Object.keys(WORDS).filter((name) => !shown.has(same(WORDS[name]!)))).toEqual([]);
});

import { z } from "zod";
import { LINK_ASK_DECISIONS } from "../db";
import { route, errorBody, type RouteContract } from "../http-contract";

const text = z.string();
const failures = { 400: errorBody, 401: errorBody, 403: errorBody, 409: errorBody };
const ok = z.object({ ok: z.literal(true) });
const work = { itemId: text, itemKey: text, title: text };
const item = z.object({
  ...work,
  questionId: text.nullable(),
  undeliveredTo: text.optional(),
  wait: z.enum(["question", "rounds", "closeout", "start", "risk"]),
  askedAt: z.number(),
});
const result = z.object({ ...work, state: text, endedAt: z.number() });
export const MAX_NOTE = 10_000;
export const answerContract = route({
  method: "POST",
  path: "/api/questions/answer",
  summary: "Answer a question",
  request: z.object({ questionId: text, answer: text.max(MAX_NOTE).trim().min(1) }),
  responses: { 200: ok.extend({ queued: z.literal(true).optional() }), ...failures },
});
export const linkContract = route({
  method: "POST",
  path: "/api/link-asks",
  summary: "Submit a decision",
  request: z.object({
    questionId: text,
    decision: z.enum(Object.values(LINK_ASK_DECISIONS).flat()),
    note: text.max(MAX_NOTE).nullish(),
    bypasses: z.unknown().optional(),
  }),
  responses: { 200: ok, ...failures },
});
export const needsInputContract = route({
  method: "GET",
  path: "/api/needs-input",
  summary: "List waits and recent results",
  responses: {
    200: z.object({ count: z.number(), items: item.array(), results: result.array().optional() }),
    401: errorBody,
  },
});
export const HTTP_CONTRACTS: readonly RouteContract[] = [
  answerContract,
  linkContract,
  needsInputContract,
];

import { fullStatusFixture, type FullStatus } from "../../src/dashboard/test/fixtures";
import { statusApi, type Screen } from "./screen";

const full = fullStatusFixture();
const [links, retention] = full.questions as [
  FullStatus["questions"][number],
  FullStatus["questions"][number],
];
full.questions = [
  {
    ...links,
    context: "apps/api/exports/links.ts\nexpiresIn: /* ??? seconds */",
    askedAt: "2026-10-09T20:40:00.000Z",
  },
  { ...retention, askedAt: "2026-10-09T22:01:00.000Z" },
];
const api = statusApi(full);

const inPaws = fullStatusFixture();
const link = (key: string) => [
  { label: "Answer in Linear", href: `https://linear.app/acme/issue/${key}` },
];
inPaws.questions = [
  {
    ...links,
    id: "Q-42",
    itemId: "ENG-103",
    title: "Which columns does the audit export need?",
    body: "Which columns does the audit export need?",
    context:
      "The request asks for a spreadsheet of sign-ins but not which columns. Finance reads only the first four.\n\nsrc/audit/export.ts\ncolumns: AuditColumn[] = []",
    options: ["Time, person and action", "Every stored column", "Time and person only"],
    recommendedOption: 0,
    answerable: true,
    claimedBy: null,
    askedAt: "2026-10-09T19:05:00.000Z",
    links: [],
  },
  {
    ...retention,
    id: "Q-43",
    askedAt: "2026-10-09T20:40:00.000Z",
    links: link("ENG-100"),
  },
  {
    ...links,
    id: "Q-44",
    itemId: "ENG-104",
    title: "Should the webhook retry on a 429 answer?",
    context: "",
    body: "The provider sends no Retry-After header.",
    options: ["Retry with backoff", "Give up after one try"],
    recommendedOption: null,
    answerable: true,
    claimedBy: null,
    askedAt: "2026-10-09T21:32:00.000Z",
    links: link("ENG-104"),
  },
];
const inPawsApi = {
  ...statusApi(inPaws),
  "/api/needs-input": {
    count: 2,
    results: [
      {
        itemId: "ENG-106",
        itemKey: "ENG-106",
        title: "Update the audit export",
        state: "failed",
        endedAt: Date.parse("2026-10-09T21:00:00.000Z"),
      },
    ],
    items: [
      {
        questionId: "Q-42",
        itemId: "ENG-103",
        itemKey: "ENG-103",
        title: "Signed URL delivery",
        wait: "question",
        askedAt: Date.parse("2026-10-09T19:05:00.000Z"),
      },
      {
        questionId: null,
        itemId: "ENG-105",
        itemKey: "ENG-105",
        title: "Rotate the export signing key",
        wait: "start",
        askedAt: Date.parse("2026-10-09T21:50:00.000Z"),
      },
    ],
  },
};

const none = fullStatusFixture();
none.questions = [];

export default [
  { name: "questions", path: "/questions", api },
  { name: "question", path: "/questions/Q-40", api },
  { name: "question-answer-form", path: "/questions/Q-42", api: inPawsApi },
  { name: "question-answered", path: "/questions/Q-39", api },
  { name: "questions-empty", path: "/questions", api: statusApi(none) },
] satisfies Screen[];

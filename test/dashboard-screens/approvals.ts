import type {
  ApprovalDetailResponse,
  ApprovalListResponse,
  StatusApproval,
  StatusApprovalItem,
  StatusApprovalRow,
  StatusEvidence,
  StatusVisualReview,
} from "../../src/dashboard/src/contract";
import { SCREEN_NOW, statusApi, type Screen } from "./screen";

const HEAD = {
  source: "live" as const,
  generatedAt: SCREEN_NOW,
  project: { name: "Acme", team: "ENG", repo: "acme/platform", workspace: "Acme" },
};
const COMMIT = "4b317d5e".padEnd(40, "0");
const at = (minutesAgo: number) =>
  new Date(Date.parse(SCREEN_NOW) - minutesAgo * 60_000).toISOString();
const id = (index: number) => `01JBAPPROVAL00000000000${String(index).padStart(3, "0")}`;

/* Why: A made-up export page, drawn so that no real screen is in the pictures. */
function drawing(button: number, extra = "", rows = "#b4b4c0"): string {
  const lines = [0, 1, 2, 3].map(
    (row) =>
      `<rect x="60" y="${190 + row * 60}" width="${420 + ((row * 90) % 210)}" height="14" rx="4" fill="${rows}"/>`,
  );
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="480" viewBox="0 0 1280 480" font-family="sans-serif"><rect width="1280" height="480" fill="#ffffff"/><text x="60" y="110" font-size="32" font-weight="600" fill="#26262c">Exports</text><rect x="${button}" y="76" width="160" height="48" rx="8" fill="#5b5bd6"/><text x="${button + 80}" y="106" font-size="18" text-anchor="middle" fill="#ffffff">New export</text>${lines.join("")}${extra}</svg>`;
}
const marked = (x: number) =>
  `<rect x="${x}" y="62" width="188" height="76" rx="12" fill="none" stroke="#e5484d" stroke-width="5"/>`;

const FILES: [name: string, picture: string][] = [
  ["Export page", drawing(1060)],
  ["Create an export", ""],
  ["Header before", drawing(260)],
  ["Header after", drawing(1060)],
  ["Header differences", drawing(1060, marked(246) + marked(1046), "#e4e4ea")],
  ["Export page, round 1", drawing(260)],
];
const evidence = FILES.map(([displayName, picture], index): StatusEvidence => ({
  id: id(index),
  itemId: "ENG-101",
  runId: "r-101",
  checkId: "release-screens",
  attempt: 1,
  kind: picture ? "image" : "video",
  mediaType: picture ? "image/png" : "video/webm",
  displayName,
  sizeBytes: 84_000,
  headCommit: COMMIT,
  publishedAt: at(12),
  publisher: "Claude",
}));
const pictures = {
  ...Object.fromEntries(
    FILES.flatMap(([, picture], index) =>
      picture ? [[`/api/evidence/${id(index)}`, picture]] : [],
    ),
  ),
  "/api/evidence/mark-1": drawing(260, marked(246)),
};

const QUESTION = "Does the export page look right on every screen?";
const ITEMS: StatusApprovalItem[] = [
  {
    kind: "text",
    title: "What changed",
    text: "New export moved to the right of the heading.\nThe list and its filters stay as they were.",
  },
  { kind: "image", title: "Export page", evidenceId: id(0) },
  { kind: "video", title: "Create an export", evidenceId: id(1) },
  { kind: "compare", title: "Header", before: id(2), after: id(3), difference: id(4) },
  { kind: "preview", title: "The running app", url: "https://preview.example/exports" },
];
const first: StatusVisualReview = {
  questionId: "q-1",
  checkId: "release-screens",
  round: 1,
  state: "changes_requested",
  evidenceIds: [id(5)],
  commit: "a1c9e072".padEnd(40, "0"),
  askedAt: at(80),
  answeredBy: "Aisha Khan",
  answeredAt: at(72),
  feedback: "Put New export on the right, level with the heading.",
  marks: [{ id: "mark-1", evidenceId: id(5) }],
  approval: {
    question: QUESTION,
    draw: true,
    items: [{ kind: "image", title: "Export page", evidenceId: id(5) }],
  },
};
const second: StatusVisualReview = {
  questionId: "q-2",
  checkId: "release-screens",
  round: 2,
  state: "waiting",
  evidenceIds: evidence.slice(0, 5).map((entry) => entry.id),
  commit: COMMIT,
  askedAt: at(12),
  answeredBy: null,
  answeredAt: null,
  feedback: null,
  approval: { question: QUESTION, draw: true, items: ITEMS },
};

const row: StatusApprovalRow = {
  questionId: "q-2",
  checkId: "release-screens",
  question: QUESTION,
  items: ITEMS.length,
  round: 2,
  askedAt: at(12),
  itemId: "ENG-101",
  title: "Export the audit log",
  owner: "Aisha Khan",
  mayAnswer: true,
};
const ROWS: StatusApprovalRow[] = [
  {
    ...row,
    questionId: "q-0",
    checkId: "copy",
    question: "Is the wording of the retention notice right?",
    items: 1,
    round: 1,
    askedAt: at(190),
    itemId: "ENG-100",
    title: "Retention job with a legal hold",
    owner: "Jamie Chen",
    mayAnswer: false,
  },
  row,
  {
    ...row,
    questionId: "q-3",
    checkId: "visual-proof",
    question:
      "Do the expired download link, the settings of the link and the mail that announces it all read well together?",
    items: 41,
    round: 1,
    askedAt: at(4),
    itemId: "ENG-103",
    title: "Expired download links",
  },
];

const list = (approvals: StatusApprovalRow[]): ApprovalListResponse => ({ ...HEAD, approvals });
const request = (input: Partial<StatusApproval>): ApprovalDetailResponse => ({
  ...HEAD,
  approval: { ...row, open: true, reviews: [first, second], evidence, ...input },
});
const api = { ...statusApi(), "/api/approvals": list(ROWS) };

export default [
  { name: "approvals", path: "/approvals", widths: [1440, 390], api },
  {
    name: "approvals-empty",
    path: "/approvals",
    widths: [1440, 390],
    api: { ...api, "/api/approvals": list([]) },
  },
  {
    name: "approval",
    path: "/approvals/q-2",
    widths: [1440, 390],
    api: { ...api, "/api/approvals/q-2": request({}) },
    pictures,
    ready: "#visual-review h2",
  },
  {
    name: "approval-waiting",
    path: "/approvals/q-2",
    widths: [1440, 390],
    api: {
      ...api,
      "/api/approvals/q-2": request({
        mayAnswer: false,
        reviews: [
          {
            ...second,
            approval: {
              ...second.approval!,
              items: [ITEMS[1]!, { kind: "preview", title: "The running app" }],
            },
          },
        ],
      }),
    },
    pictures,
    ready: "#visual-review h2",
  },
  {
    name: "approval-answered",
    path: "/approvals/q-1",
    widths: [1440, 390],
    api: {
      ...api,
      "/api/approvals/q-1": request({
        questionId: "q-1",
        round: 1,
        open: false,
        mayAnswer: false,
      }),
    },
    pictures,
    ready: ".visual-review [role=status]",
  },
] satisfies Screen[];

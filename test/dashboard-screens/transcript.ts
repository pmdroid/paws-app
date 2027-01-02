import type { ActivityKind, TranscriptEntry } from "../../src/dashboard/src/contract";
import { SCREEN_NOW, type Screen } from "./screen";

type Line = [minutesAgo: number, session: number, kind: ActivityKind, text: string];

const LINES: Line[] = [
  [95, 1, "system", "I'll start with the export worker and its tests."],
  [94, 1, "tool", "bun test test/export-worker.test.ts\n4 pass\n2 fail"],
  [60, 1, "system", "Agent turn ended: end_turn"],
  [
    41,
    2,
    "prompt",
    "Closeout findings: exports.list returns rows of another workspace when the filter is empty.",
  ],
  [
    40.6,
    2,
    "system",
    "The list query drops the workspace condition when no filter is set. I'll add the condition first, then a test that reads as a member of another workspace.",
  ],
  [
    40.1,
    2,
    "tool",
    'rg -n "listExports" src\nsrc/exports/list.ts:18:export async function listExports(\nsrc/exports/routes.ts:42:  const rows = await listExports(db, filter);\ntest/exports-list.test.ts:9:import { listExports } from "../src/exports";',
  ],
  [39.7, 2, "tool", "sed -n 1,60p src/exports/list.ts"],
  [38.9, 2, "action", "Edit src/exports/list.ts"],
  [38.2, 2, "action", "Edit test/exports-list.test.ts"],
  [
    37.4,
    2,
    "err",
    'bun test test/exports-list.test.ts\nerror: expect(received).toEqual(expected)\n\n  []\n+ [{ id: "export-2", workspace: "web" }]\n\n  at test/exports-list.test.ts:31:24\n 5 pass\n 1 fail',
  ],
  [
    36.8,
    2,
    "system",
    "The test seeds the second workspace with the same export id, so the join still matches. I'll key the join by workspace as well.",
  ],
  [36.1, 2, "action", "Edit src/exports/list.ts"],
  [
    35.4,
    2,
    "tool",
    "bun test test/exports-list.test.ts\n 6 pass\n 0 fail\nRan 6 tests across 1 file.",
  ],
  [34.9, 2, "tool", "bun run typecheck"],
  [34.2, 2, "ok", "Type check passed."],
  [33.5, 2, "thought", "The export button also needs a label for screen readers."],
  [32.8, 2, "action", "Edit src/dashboard/exports-page.tsx"],
  [31.6, 2, "tool", "bun run lint\nFound 0 warnings and 0 errors."],
  [
    30.2,
    2,
    "elicitation",
    "How long should export download links stay valid: 15 minutes, 24 hours or 7 days?",
  ],
  [12.4, 2, "prompt", "Aisha Khan answered: 24 hours."],
  [11.8, 2, "action", "Edit src/exports/deliver.ts"],
  [10.3, 2, "tool", "bun test test/exports\n 21 pass\n 0 fail\nRan 21 tests across 4 files."],
  [
    9.6,
    2,
    "system",
    "Members now only see exports of their own workspace, and download links expire after 24 hours. Both have a test.",
  ],
  [9.4, 2, "tool", 'git commit -m "Keep exports inside their workspace"\n 5 files changed'],
];

const entries: TranscriptEntry[] = LINES.map(([minutesAgo, session, kind, text]) => ({
  at: new Date(Date.parse(SCREEN_NOW) - minutesAgo * 60_000).toISOString(),
  kind,
  text,
  session,
  ...(text.startsWith("Agent turn ended") ? { turnEnded: true } : {}),
}));

const transcript = {
  path: "/runs/r-101/transcript",
  api: { "/api/runs/transcript": entries },
  ready: "main .issue-feed-entry",
};

export default [
  { ...transcript, name: "transcript" },
  {
    ...transcript,
    name: "transcript-empty",
    api: { "/api/runs/transcript": [] },
    ready: 'main .transcript-note:has-text("Waiting for agent output.")',
  },
] satisfies Screen[];

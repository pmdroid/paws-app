import { expect, test } from "bun:test";
import type { StatusActivity, StatusRun, StatusSessionTimeline } from "../contract";
import type { TranscriptGroup } from "./transcript-filter";
import { transcriptPreview } from "./issue-transcript";

const at = (minute: number) => `2026-12-31T20:0${minute}:00.000Z`;

const transcript: StatusActivity[] = [
  { at: at(1), kind: "tool", text: "git status --short" },
  { at: at(2), kind: "system", text: "The README change is committed." },
  { at: at(3), kind: "system", text: "Agent turn ended: end_turn" },
  { at: at(4), kind: "elicitation", text: "How should the test check pass?" },
];

const preview = (filters: TranscriptGroup[]) =>
  transcriptPreview({
    run: undefined,
    disconnected: false,
    transcriptHref: null,
    open: () => false,
    plain: (text) => text,
    filters,
    transcript,
    session: {
      pawsOnly: true,
      mirrorQuestions: false,
      questions: [],
      activities: [{ at: at(0), kind: "thought", body: "Starting on paws-vm-1" }],
    },
  });

test("the Transcript tab can reveal earlier updates without leaving the issue", () => {
  const draw = (earlier: number) =>
    transcriptPreview({
      run: undefined,
      disconnected: false,
      transcriptHref: null,
      open: () => false,
      plain: (text) => text,
      filters: ["messages"],
      earlier,
      transcript: Array.from({ length: 25 }, (_, i) => ({
        at: at(1),
        kind: "thought",
        text: "Update " + i,
      })),
    });
  const recent = draw(0);
  expect(recent).toContain("Show earlier updates");
  expect(recent).not.toContain("Update 0");
  expect(recent).toContain("Update 24");
  expect(draw(50)).toContain("Update 0");
  expect(draw(50)).not.toContain("Show earlier updates");
});

test("the issue transcript shows the run's agent messages under Messages", () => {
  const html = preview(["messages"]);
  expect(html).toContain("The README change is committed.");
  expect(html).not.toContain("git status --short");
  expect(html).not.toContain("Agent turn ended");
});

test("the issue transcript shows the run's tool calls when Tool calls is chosen", () => {
  const html = preview(["tools"]);
  expect(html).toContain("git status --short");
  expect(html).not.toContain("The README change is committed.");
});

test("the issue transcript files turn ends under System events", () => {
  expect(preview(["events"])).toContain("Agent turn ended: end_turn");
});

test("the issue transcript leaves the run's questions to the question list", () => {
  expect(preview(["messages"])).not.toContain("How should the test check pass?");
});

test("the issue transcript shows a line once when the session already has it", () => {
  const html = transcriptPreview({
    run: undefined,
    disconnected: false,
    transcriptHref: null,
    open: () => false,
    plain: (text) => text,
    filters: ["messages"],
    transcript: [{ at: at(1), kind: "system", text: "Starting on paws-vm-1" }],
    session: {
      pawsOnly: true,
      mirrorQuestions: false,
      questions: [],
      activities: [{ at: at(0), kind: "thought", body: "Starting on paws-vm-1" }],
    },
  });
  expect(html.split("Starting on paws-vm-1").length - 1).toBe(1);
});

type Post = StatusSessionTimeline["activities"][number];

const shownRows = (
  rows: StatusActivity[],
  posts: Post[] = [],
  activity: StatusActivity[] = [],
  filters: TranscriptGroup[] = ["messages", "tools"],
) =>
  [
    ...transcriptPreview({
      run: activity.length ? ({ id: "run-1", agent: "claude", activity } as StatusRun) : undefined,
      disconnected: false,
      transcriptHref: null,
      open: () => false,
      plain: (text) => text,
      filters,
      transcript: rows,
      session: { pawsOnly: true, mirrorQuestions: false, questions: [], activities: posts },
    }).matchAll(/data-feed-kind="(\w+)".*?datetime="[^"]*T20:(\d\d):/g),
  ].map(([, kind, minute]) => `${kind} ${Number(minute)}`);

const call = (minute: number, text = "git status"): StatusActivity => ({
  ...{ at: at(minute), kind: "tool", text },
});
const post = (minute: number, kind: Post["kind"], more: Partial<Post> = {}): Post => ({
  ...{ at: at(minute), kind, body: "git status" },
  ...more,
});

test("a tool call stays when a message, an error or a person's words have its text", () => {
  expect(shownRows([call(1)], [post(1, "thought")])).toEqual(["tool 1", "thought 1"]);
  expect(shownRows([call(1)], [post(1, "error")])).toEqual(["tool 1"]);
  expect(shownRows([call(1)], [post(1, "action", { personMessage: true })])).toEqual([
    "tool 1",
    "prompt 1",
  ]);
  expect(shownRows([call(1)], [], [{ ...call(1), kind: "thought" }])).toEqual([
    "thought 1",
    "tool 1",
  ]);
});

test("a tool call that Paws also posted shows once", () => {
  const seconds = "2026-12-31T20:01:02.000Z";
  expect(shownRows([call(1)], [post(1, "action", { at: seconds })])).toEqual(["action 1"]);
  expect(shownRows([call(1)], [], [{ ...call(1), at: seconds }])).toEqual(["tool 1"]);
});

test("one posted call hides one row, the nearest, and none of a call long before", () => {
  const activity: StatusActivity = { ...call(3), kind: "action" };
  const rows = [call(1), call(2, "git diff"), call(3), call(3)];
  expect(shownRows(rows, [post(3, "action")], [activity])).toEqual([
    "tool 1",
    "tool 2",
    "action 3",
    "tool 3",
  ]);
  expect(shownRows([call(5)], [post(1, "action")])).toEqual(["action 1", "tool 5"]);
});

test("equal tool calls with another between them stay, in the order they ran", () => {
  expect(shownRows([call(3), call(2, "git diff"), call(1)])).toEqual([
    "tool 1",
    "tool 2",
    "tool 3",
  ]);
});

test("a message that Paws also posted shows once, whatever kind the post has", () => {
  for (const kind of ["thought", "action"] as const)
    expect(shownRows([{ ...call(1), kind: "system" }], [post(4, kind)])).toEqual([`${kind} 4`]);
});

import { expect, test } from "bun:test";
import type { StatusActivity } from "../contract";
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

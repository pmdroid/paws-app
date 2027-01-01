import type {
  StatusItem,
  StatusMergeEntry,
  StatusMergeOutcome,
  StatusMergeSettings,
} from "../../src/dashboard/src/contract";
import { fullStatusFixture, type FullStatus } from "../../src/dashboard/test/fixtures";
import { SCREEN_NOW, statusApi, type Screen } from "./screen";

const QUEUE: StatusMergeSettings = { order: "queue", mainMoved: "ci", rule: null };
const GREEN: StatusMergeSettings = { order: "ci-green", mainMoved: "ci", rule: null };
const ago = (minutes: number) => new Date(Date.parse(SCREEN_NOW) - minutes * 60_000).toISOString();

type Lane = { project: string; owner: string; repository: string };
const AUDIT: Lane = {
  project: "Audit log export",
  owner: "Aisha Khan",
  repository: "acme/platform",
};
const RUNNERS: Lane = {
  project: "Runner hardening",
  owner: "Aisha Khan",
  repository: "acme/platform",
};
const INBOX: Lane = { project: "Web inbox", owner: "Aisha Khan", repository: "acme/web" };
const SITE: Lane = { project: "Landing page", owner: "Mara Lind", repository: "acme/web" };
const SEARCH: Lane = {
  project: "Dashboard search",
  owner: "Jonas Berg",
  repository: "acme/platform",
};

function build() {
  const full: FullStatus = {
    ...fullStatusFixture(),
    items: [],
    runs: [],
    questions: [],
    verdicts: [],
    evidence: [],
    mergeQueue: [],
    mergeHistory: [],
  };
  const add = (lane: Lane, id: string, title: string, pr: number, state: StatusItem["state"]) =>
    full.items.push({
      id,
      title,
      state,
      agent: "Claude",
      assignee: lane.owner,
      owner: lane.owner,
      project: { id: lane.project, name: lane.project },
      blockers: [],
      attempts: 1,
      branch: `paws/${id.toLowerCase()}`,
      runId: null,
      pr: { number: pr, url: `https://github.com/${lane.repository}/pull/${pr}` },
      links: [],
    });
  return {
    full,
    wait(
      lane: Lane,
      [id, title, pr, minutes]: [string, string, number, number],
      entry: Partial<StatusMergeEntry> & Pick<StatusMergeEntry, "waitingFor">,
    ) {
      add(lane, id, title, pr, "merge_queue");
      full.mergeQueue.push({
        position: null,
        itemId: id,
        repository: lane.repository,
        enqueuedAt: ago(minutes),
        acceptedAt: ago(minutes),
        detail: null,
        settings: QUEUE,
        steps: ["Rebase onto main", "Re-run Closeout", "Squash merge"].map((name) => ({
          name,
          state: "wait",
          detail: null,
        })),
        ...entry,
      });
    },
    finish(
      lane: Lane,
      [id, title, pr, minutes]: [string, string, number, number],
      reason: StatusMergeOutcome["reason"] = null,
    ) {
      add(lane, id, title, pr, reason ? "running" : "merged");
      full.mergeHistory!.push({
        itemId: id,
        repository: lane.repository,
        outcome: reason ? "back_with_agent" : "merged",
        reason,
        at: ago(minutes),
        settings: QUEUE,
      });
    },
  };
}

const EXPORT: [string, string, number, number] = ["ENG-101", "Export job worker", 479, 185];

const lanes = build();
lanes.wait(AUDIT, EXPORT, {
  position: 1,
  waitingFor: "ci",
  wait: { code: "branch_updated", main: "a1c9e07" },
  detail: "Branch updated onto main a1c9e07, waiting for CI.",
  ciWait: {
    head: "b7e21aa",
    startedAt: ago(9),
    passed: 4,
    total: 6,
    checks: [
      "Build dashboard",
      "Lint",
      "Typecheck",
      "Unit tests",
      "Integration tests",
      "Browser tests",
    ].map((name, index) => ({
      name,
      state: index < 4 ? "passed" : "running",
      url: null,
      startedAt: ago(9),
      completedAt: index < 4 ? ago(8 - index) : null,
      logTail: null,
      logSource: null,
      required: true,
    })),
  },
});
lanes.wait(RUNNERS, ["ENG-136", "Enroll issue VMs automatically with a narrow identity", 481, 18], {
  position: 1,
  waitingFor: "ahead",
  after: { itemId: "ENG-101", files: [] },
});
lanes.wait(INBOX, ["ENG-129", "Poll the inbox once a minute and merge the delta", 20, 6], {
  position: 1,
  waitingFor: "review",
  settings: { ...QUEUE, mainMoved: "green" },
});
lanes.finish(SEARCH, ["ENG-148", "Extend the command palette into a global search", 478, 95]);
lanes.finish(SEARCH, ["ENG-146", "Add a search field to settings and workspace pages", 476, 140]);
lanes.finish(SEARCH, ["ENG-145", "Add a text search to the merge queue", 475, 190]);
lanes.finish(SEARCH, ["ENG-140", "Add a text search to the issues list", 470, 260]);

const busy = build();
busy.wait(AUDIT, EXPORT, {
  position: 1,
  waitingFor: "ci",
  steps: ["Rebase onto main", "Re-run Closeout", "Squash merge"].map((name) => ({
    name,
    state: "done",
    detail: null,
  })),
});
busy.wait(AUDIT, ["ENG-105", "CSV and JSON formatters", 484, 72], {
  position: 2,
  waitingFor: "ci",
  wait: { code: "branch_updated", main: "a1c9e07" },
  detail:
    "Main changed src/export/csv.ts, which this pull request changes too. Branch updated onto main a1c9e07, waiting for CI.",
  ciWait: { head: "b7e21aa", startedAt: ago(9), checks: [], passed: 5, total: 7 },
  waiting: {
    kind: "pr_ci",
    runUrl: "https://github.com/acme/platform/actions/runs/81",
    since: ago(9),
  },
});
busy.wait(
  AUDIT,
  ["ENG-107", "Fix the export time zone for every report that crosses midnight", 486, 41],
  {
    position: 3,
    waitingFor: "ahead",
    detail: "Starts when #484 merges",
    after: { itemId: "ENG-105", files: ["src/export/csv.ts"] },
    settings: { order: "queue", mainMoved: "closeout", rule: "Bug" },
  },
);
busy.wait(AUDIT, ["ENG-108", "Store the export format on the job", 487, 12], {
  waitingFor: "review",
  wait: { code: "changes_requested" },
  detail: "Changes were requested on the pull request. It merges once approved.",
});
busy.wait(RUNNERS, ["ENG-136", "Enroll issue VMs automatically", 481, 34], {
  position: 1,
  waitingFor: "closeout",
  detail: "Re-checking, keeps its place.",
});
busy.wait(RUNNERS, ["ENG-137", "Drop root before the first checkout", 489, 5], {
  position: 2,
  waitingFor: "branch_update",
});
busy.wait(SITE, ["ENG-120", "Landing copy", 31, 4], {
  waitingFor: "ci",
  settings: GREEN,
  wait: { code: "no_checks" },
  detail: "Waiting for CI on the candidate commit.",
});
busy.finish(SEARCH, ["ENG-147", "Rank palette results by recency", 477, 26], "conflict");
busy.finish(RUNNERS, ["ENG-133", "Report the runner's free disk space", 473, 210], "ci_failed");
busy.finish(SEARCH, ["ENG-146", "Add a search field to the settings pages", 476, 140]);

export default [
  { name: "merge-queue", path: "/merge-queue", api: statusApi(lanes.full) },
  {
    name: "merge-queue-expanded",
    path: "/merge-queue",
    api: statusApi(busy.full),
    act: async (page) => {
      await page.keyboard.press("j");
      await page.keyboard.press("Enter");
    },
  },
  { name: "merge-queue-empty", path: "/merge-queue", api: statusApi(build().full) },
] satisfies Screen[];

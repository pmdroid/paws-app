import { mergeQueueOf, fullStatusFixture, type FullStatus } from "../../test/fixtures";
import { describe, expect, test } from "bun:test";
import {
  parseMergeQueueResponse,
  statusIntegrity,
  type MergeQueueResponse,
  type StatusItem,
  type StatusMergeEntry,
  type StatusMergeSettings,
} from "../contract";
import { render, type RenderModel } from "./render";
import { matchRoute, routePath } from "./route";
import { NAVIGATION } from "./navigation";

const NOW = "2026-10-22T12:00:00.000Z";
const QUEUE: StatusMergeSettings = { order: "queue", mainMoved: "ci", rule: null };
const GREEN: StatusMergeSettings = { order: "ci-green", mainMoved: "ci", rule: null };

function item(id: string, title: string, repository: string, pr: number): StatusItem {
  return {
    id,
    title,
    state: "merge_queue",
    agent: "Claude",
    assignee: "Unassigned",
    owner: "Aisha Khan",
    project: { id: "audit", name: "Audit log export" },
    blockers: [],
    attempts: 1,
    branch: `paws/${id}`,
    runId: null,
    pr: { number: pr, url: `https://github.com/${repository}/pull/${pr}` },
    links: [],
  };
}

function entry(
  itemId: string,
  repository: string | null,
  position: number | null,
  waitingFor: StatusMergeEntry["waitingFor"],
  minutesAgo: number,
  settings: StatusMergeSettings = QUEUE,
  detail: string | null = null,
): StatusMergeEntry {
  const at = new Date(Date.parse(NOW) - minutesAgo * 60_000).toISOString();
  return {
    position,
    itemId,
    repository,
    enqueuedAt: at,
    acceptedAt: at,
    waitingFor,
    detail,
    settings,
    steps: [],
  };
}

function twoRepositories(): FullStatus {
  const snapshot = fullStatusFixture();
  snapshot.generatedAt = NOW;
  snapshot.items = [
    item("ENG-101", "Audit log model", "acme/platform", 412),
    item("ENG-102", "CSV / JSON formatters", "acme/platform", 415),
    item("ENG-107", "Fix export timezone", "acme/platform", 418),
    item("ENG-120", "Landing copy", "acme/web", 31),
    item("ENG-121", "Footer links", "acme/web", 32),
    { ...item("ENG-130", "Retention job", "acme/platform", 420), state: "running" },
    { ...item("ENG-99", "Export button", "acme/platform", 405), state: "merged" },
  ];
  snapshot.runs = [];
  snapshot.questions = [];
  snapshot.verdicts = [];
  snapshot.evidence = [];
  snapshot.mergeQueue = [
    entry(
      "ENG-101",
      "acme/platform",
      1,
      "ci",
      50,
      QUEUE,
      "Branch updated onto main 9f1c2ab. CI 4 of 6 checks done.",
    ),
    entry("ENG-102", "acme/platform", 2, "ahead", 35, QUEUE, "Starts when #412 merges"),
    entry(
      "ENG-107",
      "acme/platform",
      3,
      "ahead",
      10,
      { order: "queue", mainMoved: "closeout", rule: "Bug" },
      "Starts when #415 merges",
    ),
    entry("ENG-120", "acme/web", null, "ci", 5, GREEN),
    entry("ENG-121", "acme/web", null, "review", 125, GREEN),
  ];
  snapshot.mergeHistory = [
    {
      itemId: "ENG-99",
      repository: "acme/platform",
      outcome: "merged",
      reason: null,
      at: "2026-10-22T10:00:00.000Z",
      settings: QUEUE,
    },
    {
      itemId: "ENG-130",
      repository: "acme/platform",
      outcome: "back_with_agent",
      reason: "conflict",
      at: "2026-10-22T11:30:00.000Z",
      settings: QUEUE,
    },
  ];
  return snapshot;
}

function resource(snapshot: FullStatus): MergeQueueResponse {
  const parsed = parseMergeQueueResponse(JSON.parse(JSON.stringify(mergeQueueOf(snapshot))));
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.response;
}

function page(
  snapshot: FullStatus,
  mergeLanes?: RenderModel["mergeLanes"],
  owners: Record<string, string> = {},
): string {
  const queue = resource(snapshot);
  for (const issue of queue.issues) issue.ownerId = owners[issue.id] ?? null;
  return render({
    route: { view: "mergeQueue" },
    phase: "ready",
    mergeQueue: queue,
    ...(mergeLanes ? { mergeLanes } : {}),
    error: null,
    engineUrl: null,
  }).content;
}

function rowHtml(html: string, itemId: string): string {
  const at = html.indexOf(`data-merge-row="${itemId}"`);
  if (at === -1) return "";
  const rest = html.slice(html.indexOf(">", at) + 1);
  return rest.slice(0, rest.search(/<div role="listitem"|<\/section>/));
}

function rowText(html: string, itemId: string): string {
  return rowHtml(html, itemId)
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function lane(html: string, sub: string): string {
  const section = html.split('<section class="mq-lane').find((part) => part.includes(`>${sub}<`));
  return section ?? "";
}

const segments = (html: string) =>
  [...html.matchAll(/<i data-step="(\w+)">/g)].map((match) => match[1]);

function steps(...states: StatusMergeEntry["steps"][number]["state"][]): StatusMergeEntry["steps"] {
  return states.map((state, index) => ({
    name: `step ${index + 1}`,
    state,
    detail: `detail ${index + 1}`,
  }));
}

describe("merge queue page", () => {
  test("is a Work page at /merge-queue with a count badge of the waiting tasks", () => {
    expect(NAVIGATION[0].views).toContain("mergeQueue");
    expect(routePath({ view: "mergeQueue" })).toBe("/merge-queue");
    expect(matchRoute("/merge-queue")).toEqual({ view: "mergeQueue" });
    expect(resource(twoRepositories()).entries).toHaveLength(5);
  });

  test("each lane is a section: name, person and repository, its policy once, its rows in order", () => {
    const snapshot = twoRepositories();
    expect(statusIntegrity(snapshot)).toEqual([]);
    const html = page(snapshot);
    expect(html).toContain("<h1>Merge queue</h1>");
    expect(html).toContain("Refresh checks");
    expect(html).toContain("Merge lane");
    const platform = lane(html, "Aisha Khan · acme/platform");
    const web = lane(html, "Aisha Khan · acme/web");
    expect(html.indexOf(platform)).toBeLessThan(html.indexOf(web));
    expect(platform).toContain(">Audit log export</h2>");
    expect(platform.match(/class="mq-chip"/g)).toHaveLength(2);
    expect(platform).toContain("Merge order: queue");
    expect(platform).toContain("After main moves: re-check CI");
    expect(web).toContain("Merge order: each when green");
    expect(platform.indexOf("ENG-101")).toBeLessThan(platform.indexOf("ENG-102"));
    expect(platform.indexOf("ENG-102")).toBeLessThan(platform.indexOf("ENG-107"));
    expect(rowText(html, "ENG-102")).toBe(
      "CSV / JSON formatters 2 · ENG-102 · acme/platform · Aisha Khan #415 Waiting for ENG-101 35m",
    );
    expect(rowText(html, "ENG-120")).toBe(
      "Landing copy ENG-120 · acme/web · Aisha Khan #31 Waiting on CI 5m",
    );
    expect(html).toContain('href="https://github.com/acme/web/pull/31"');
    for (const gone of ["mergeable(", "<table", 'class="card', 'class="st ', 'class="tag'])
      expect(html).not.toContain(gone);
  });

  test("the first waiting row opens to its branch and four steps, and a person can close it", () => {
    const snapshot = twoRepositories();
    const html = page(snapshot);
    expect(html.match(/class="mq-steps"/g)).toHaveLength(1);
    expect(rowText(html, "ENG-101")).toBe(
      "Audit log model 1 · ENG-101 · acme/platform · Aisha Khan #412 Waiting on CI · 4 of 6 checks 50m paws/ENG-101 main Rebase onto main 9f1c2ab Re-run Closeout Check closeout-verified Squash merge Open ENG-101",
    );
    expect(rowHtml(html, "ENG-101")).toContain('aria-expanded="true"');
    const opened = new Map([
      ["ENG-101", false],
      ["ENG-107", true],
    ]);
    const moved = page(snapshot, { filter: "all", userId: null, opened, selected: "ENG-107" });
    expect(rowHtml(moved, "ENG-101")).not.toContain("mq-steps");
    expect(rowText(moved, "ENG-107")).toEndWith(
      "Squash merge Bug rule: merge order: queue, after main moves: re-run closeout Open ENG-107",
    );
    expect(moved.match(/data-selected="true"/g)).toHaveLength(1);
    expect(moved).toContain('data-merge-row="ENG-107" data-selected="true"');
  });

  test("the first row is selected until a person moves, and again when their row is gone", () => {
    const snapshot = twoRepositories();
    const first = 'data-merge-row="ENG-101" data-selected="true"';
    expect(page(snapshot)).toContain(first);
    expect(page(snapshot, { filter: "all", userId: null, selected: "ENG-1" })).toContain(first);
    snapshot.mergeQueue = [];
    expect(page(snapshot)).toContain('data-merge-row="ENG-130" data-selected="true"');
  });

  test("the steps follow what the task waits for when the merge job reports none", () => {
    const states = (waitingFor: StatusMergeEntry["waitingFor"], own: string[] = []) => {
      const snapshot = twoRepositories();
      snapshot.mergeQueue = [
        {
          ...entry("ENG-101", "acme/platform", 1, waitingFor, 5),
          steps: steps(...((own.length ? own : ["wait", "wait", "wait"]) as "wait"[])),
        },
      ];
      return segments(page(snapshot)).join(" ");
    };
    expect(states("ahead")).toBe("wait wait wait wait");
    expect(states("rate_limit")).toBe("wait wait wait wait");
    expect(states("branch_update")).toBe("run wait wait wait");
    expect(states("closeout")).toBe("done run wait wait");
    expect(states("ci")).toBe("done done run wait");
    expect(states("review")).toBe("done done done wait");
    expect(states("ci", ["run", "wait", "wait"])).toBe("run wait wait wait");
    expect(states("ci", ["done", "run", "wait", "wait"])).toBe("done run wait wait");
    expect(states("ci", ["done", "done", "done"])).toBe("done done done run");
  });

  test("every reason has its glyph and one sentence", () => {
    const snapshot = twoRepositories();
    const shown = (change: Partial<StatusMergeEntry>) => {
      snapshot.mergeQueue = [{ ...entry("ENG-101", "acme/platform", 1, "ci", 5), ...change }];
      const row = rowHtml(page(snapshot), "ENG-101");
      return [
        /ds-glyph-(\w+)/.exec(row)?.[1],
        /class="mq-text">([^<]*)</.exec(row)?.[1]?.replace("&#39;", "'"),
      ];
    };
    expect(shown({ steps: steps("done", "done") })).toEqual(["merge", "Merging"]);
    expect(
      shown({ ciWait: { head: null, startedAt: null, checks: [], passed: 5, total: 7 } }),
    ).toEqual(["running", "Waiting on CI · 5 of 7 checks"]);
    expect(
      shown({ waitingFor: "ahead", after: { itemId: "ENG-99", files: ["src/export/csv.ts"] } }),
    ).toEqual(["queued", "Waiting for ENG-99"]);
    expect(page(snapshot)).toContain("Both change csv.ts");
    expect(shown({ waitingFor: "review" })).toEqual(["awaiting", "Waiting for review"]);
    expect(
      shown({ waitingFor: "review", detail: "Changes were requested on the pull request." }),
    ).toEqual(["awaiting", "Changes requested"]);
    expect(shown({ waitingFor: "branch_update" })).toEqual(["running", "Updating the branch"]);
    expect(shown({ waitingFor: "closeout" })).toEqual([
      "verifying",
      "Re-checking, keeps its place",
    ]);
    expect(shown({ waitingFor: "rate_limit" })).toEqual([
      "queued",
      "Waiting for GitHub's rate limit",
    ]);
    expect(shown({ detail: "Waiting for a runner slot (next in line)." })).toEqual([
      "queued",
      "Waiting for a runner slot",
    ]);
    expect(shown({ detail: "Paws's host is out of disk space" })).toEqual([
      "awaiting",
      "Paws's host is out of disk space",
    ]);
  });

  test("pull requests merging together say so", () => {
    const snapshot = twoRepositories();
    snapshot.mergeQueue[0]!.steps = steps("done", "done");
    snapshot.items[1]!.mergePhase = "merging";
    const html = page(snapshot);
    expect(rowText(html, "ENG-101")).toContain("Merging · batch of 2");
    expect(rowText(html, "ENG-102")).toContain("Merging · batch of 2");
  });

  test("an error the merge job kept shows in the open row, and in full on hover", () => {
    const snapshot = twoRepositories();
    snapshot.mergeQueue[0]!.steps = [
      { name: "Rebase onto main", state: "wait", detail: "git fetch <failed>" },
    ];
    const row = rowHtml(page(snapshot), "ENG-101");
    expect(row).toContain("<span>Rebase onto main: git fetch &lt;failed&gt;</span>");
    expect(row).toContain('· Rebase onto main: git fetch &lt;failed&gt;"');
  });

  test("a task with no place in a queue says so", () => {
    const snapshot = twoRepositories();
    snapshot.mergeQueue[0] = entry("ENG-101", "acme/platform", null, "review", 3);
    const html = page(snapshot);
    expect(rowText(html, "ENG-101")).toStartWith("Audit log model – · ENG-101");
    expect(rowHtml(html, "ENG-101")).toContain('aria-label="No place yet"');
    expect(rowHtml(html, "ENG-121")).not.toContain("No place yet");
  });

  test("finished work of the last day is a plain list at the end", () => {
    const html = page(twoRepositories());
    const back = html.indexOf(">Back with the agent</h2>");
    const merged = html.indexOf(">Recently merged</h2>");
    expect(html.indexOf('data-merge-item="ENG-121"')).toBeLessThan(back);
    expect(back).toBeLessThan(merged);
    expect(html.slice(merged)).toContain("last 24 hours · 1<");
    expect(rowText(html, "ENG-130")).toBe(
      "Retention job ENG-130 · acme/platform · Aisha Khan #420 merge conflict, sent back 30m",
    );
    expect(rowText(html, "ENG-99")).toBe(
      "Export button ENG-99 · acme/platform · Aisha Khan #405 merged to main 2h",
    );
    expect(rowHtml(html, "ENG-99")).toContain("ds-glyph-merged");
    expect(rowHtml(html, "ENG-99")).toContain('aria-label="Pull request 405"');
    const snapshot = twoRepositories();
    snapshot.mergeHistory![1]!.reason = "ci_failed";
    expect(rowText(page(snapshot), "ENG-130")).toContain("CI failed, sent back");
  });

  test("a lane with nothing waiting is hidden until a search names it", () => {
    const snapshot = twoRepositories();
    snapshot.mergeQueue = snapshot.mergeQueue.filter(
      (waiting) => waiting.repository === "acme/web",
    );
    const html = page(snapshot);
    expect(html.match(/data-merge-lane=/g)).toHaveLength(1);
    expect(html).toContain('data-merge-outcome="ENG-99"');
    const named = page(snapshot, { filter: "all", userId: null, query: "acme/platform" });
    expect(lane(named, "Aisha Khan · acme/platform")).toContain("No pull requests waiting.");
    expect(named.match(/data-merge-lane=/g)).toHaveLength(1);
  });

  test("a task with no known repository is under its own last lane, with no policy", () => {
    const snapshot = twoRepositories();
    snapshot.mergeQueue.push(entry("ENG-131", null, null, "ci", 1));
    snapshot.items.push(item("ENG-131", "Lost repository", "acme/platform", 421));
    expect(resource(snapshot).entries.at(-1)?.repository).toBeNull();
    const html = page(snapshot);
    const lost = lane(html, "Aisha Khan · repository not known");
    expect(html.indexOf(lost)).toBeGreaterThan(html.indexOf(lane(html, "Aisha Khan · acme/web")));
    expect(lost).not.toContain("mq-chip");
    expect(rowText(html, "ENG-131")).toStartWith("Lost repository – · ENG-131");
  });

  test("the empty state", () => {
    const snapshot = twoRepositories();
    snapshot.mergeQueue = [];
    snapshot.mergeHistory = [];
    expect(page(snapshot)).toContain(
      "<p>Nothing is waiting to merge.</p><p>Pull requests appear here once Closeout accepts them.</p>",
    );
    expect(resource(snapshot).entries).toHaveLength(0);
    const merged = page({ ...snapshot, mergeHistory: twoRepositories().mergeHistory! });
    expect(merged).toContain("Nothing is waiting to merge.");
    expect(merged).toContain('data-merge-outcome="ENG-99"');
  });

  test("groups entries into lanes by project, person and repository, in lane order", () => {
    const snapshot = twoRepositories();
    snapshot.items.push(
      { ...item("ENG-140", "Ben's fix", "acme/platform", 430), owner: "Ben Ode", project: null },
      { ...item("ENG-141", "Ben's docs", "acme/platform", 431), owner: "Ben Ode", project: null },
    );
    snapshot.mergeQueue.push(
      entry("ENG-141", "acme/platform", 2, "ahead", 2),
      entry("ENG-140", "acme/platform", 1, "ci", 4),
    );
    const html = page(snapshot);
    const names = [
      ...html.matchAll(/<h2 id="merge-lane-[^"]*">([^<]*)<\/h2><span class="mq-sub">([^<]*)</g),
    ];
    expect(names.map((match) => `${match[1]} / ${match[2]}`)).toEqual([
      "Audit log export / Aisha Khan · acme/platform",
      "No project / Ben Ode · acme/platform",
      "Audit log export / Aisha Khan · acme/web",
    ]);
    const ben = lane(html, "Ben Ode · acme/platform");
    expect(ben.indexOf("ENG-140")).toBeLessThan(ben.indexOf("ENG-141"));
    expect(ben).not.toContain("ENG-101");
    expect(html).toContain('All lanes<span class="ds-count">3</span>');
  });

  test("My lanes shows only the lanes of the signed-in member", () => {
    const snapshot = twoRepositories();
    snapshot.items.push({ ...item("ENG-140", "Ben's fix", "acme/web", 430), owner: "Ben Ode" });
    snapshot.mergeQueue.push(entry("ENG-140", "acme/web", null, "ci", 4, GREEN));
    const owners = Object.fromEntries(
      snapshot.items.map((each) => [each.id, each.owner === "Ben Ode" ? "ben" : "aisha"]),
    );
    const all = page(snapshot, { filter: "all", userId: "ben" }, owners);
    expect(all).toMatch(/data-merge-lanes="all"[^>]* aria-pressed="true">All lanes/);
    expect(all).toContain("ENG-101");
    const mine = page(snapshot, { filter: "mine", userId: "ben" }, owners);
    expect(mine).toMatch(
      /data-merge-lanes="mine"[^>]* aria-pressed="true">My lanes<span class="ds-count">1</,
    );
    expect(mine.match(/data-merge-lane=/g)).toHaveLength(1);
    expect(mine).toContain("Ben Ode · acme/web");
    expect(mine).not.toContain("ENG-101");
    expect(page(snapshot, { filter: "mine", userId: "cy" }, owners)).toContain(
      "None of your lanes has work waiting to merge.",
    );
    expect(page(snapshot)).not.toContain("My lanes");
  });
  test("a search filters waiting and finished entries in every lane", () => {
    const snapshot = twoRepositories();
    const search = (query: string, lanes: Partial<NonNullable<RenderModel["mergeLanes"]>> = {}) =>
      page(snapshot, { filter: "all", userId: null, query, ...lanes });
    expect(page(snapshot)).toContain("data-merge-search");
    const byNumber = search("415");
    expect(byNumber).toContain('value="415"');
    expect(byNumber).toContain("ENG-102");
    for (const hidden of ["ENG-101", "ENG-107", "ENG-120", "ENG-99"])
      expect(byNumber).not.toContain(`"${hidden}"`);
    expect(byNumber.match(/data-merge-lane=/g)).toHaveLength(1);
    expect(search("eng-12")).toContain('data-merge-item="ENG-121"');
    expect(search("eng-12")).not.toContain("ENG-101");
    expect(search("TIMEZONE")).toContain('data-merge-item="ENG-107"');
    expect(search("acme/web").match(/data-merge-lane=/g)).toHaveLength(1);
    expect(search("waiting for review")).toContain("ENG-121");
    expect(search("merged")).toContain('data-merge-outcome="ENG-99"');
    expect(search("merged")).not.toContain('data-merge-outcome="ENG-130"');
    expect(search("conflict")).toContain('data-merge-outcome="ENG-130"');
    expect(search("  ")).toContain("ENG-101");
  });

  test("a search matches the branch the endpoint sends", () => {
    const snapshot = twoRepositories();
    snapshot.items[0]!.branch = "paws/audit-rows";
    const queue = resource(snapshot);
    expect(queue.issues[0]).toEqual(expect.objectContaining({ branch: "paws/audit-rows" }));
    const search = (query: string) => page(snapshot, { filter: "all", userId: null, query });
    expect(search("AUDIT-ROWS")).toContain('data-merge-item="ENG-101"');
    expect(search("paws/audit-rows")).not.toContain("ENG-102");
    expect(search("paws/ENG-12")).toContain('data-merge-item="ENG-121"');
  });

  test("a search matches the pull request title and state", () => {
    const snapshot = twoRepositories();
    snapshot.items[0]!.pr = { ...snapshot.items[0]!.pr!, title: "Store audit rows", state: "open" };
    const search = (query: string) => page(snapshot, { filter: "all", userId: null, query });
    expect(search("store AUDIT")).toContain('data-merge-item="ENG-101"');
    expect(search("store audit")).not.toContain("ENG-102");
    expect(search("open")).toContain('data-merge-item="ENG-101"');
    expect(search("open")).not.toContain('data-merge-item="ENG-102"');
  });

  test("a search applies on top of My lanes", () => {
    const snapshot = twoRepositories();
    snapshot.items.push({ ...item("ENG-140", "Ben's fix", "acme/web", 430), owner: "Ben Ode" });
    snapshot.mergeQueue.push(entry("ENG-140", "acme/web", null, "ci", 4, GREEN));
    const owners = Object.fromEntries(
      snapshot.items.map((each) => [each.id, each.owner === "Ben Ode" ? "ben" : "aisha"]),
    );
    const mine = (query: string) =>
      page(snapshot, { filter: "mine", userId: "ben", query }, owners);
    expect(mine("acme")).toContain("ENG-140");
    expect(mine("acme")).not.toContain("ENG-120");
    expect(mine("ENG-120")).toContain("No pull requests match");
  });

  test("an unmatched search shows its own empty state, and an empty queue keeps its copy", () => {
    const snapshot = twoRepositories();
    const html = page(snapshot, { filter: "all", userId: null, query: "<nothing>" });
    expect(html).toContain("No pull requests match \u201c&lt;nothing&gt;\u201d.");
    expect(html).toContain('data-action="merge-search-clear"');
    expect(html).not.toContain("data-merge-lane=");
    expect(html).not.toContain("Nothing is waiting to merge.");
    snapshot.mergeQueue = [];
    snapshot.mergeHistory = [];
    expect(page(snapshot)).not.toContain("data-merge-search");
    const empty = page(snapshot, { filter: "all", userId: null, query: "x" });
    expect(empty).toContain("Nothing is waiting to merge.");
    expect(empty).toContain("data-merge-search");
  });
});

test("PR CI waits show how long the queue has waited and link to the run", () => {
  const snapshot = twoRepositories();
  const runUrl = "https://github.com/acme/platform/actions/runs/47381783526";
  snapshot.mergeQueue![0]!.waiting = {
    kind: "pr_ci",
    runUrl,
    since: new Date(Date.now() - 8 * 60_000).toISOString(),
  };
  const html = page(snapshot);
  expect(html).toContain("waiting for PR CI ·");
  expect(html).toContain(`href="${runUrl}">run #47381783526</a>`);
  expect(html).toContain(">8 min</span>");
});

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

/** acme/platform queues three issues; acme/web merges each when green. */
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

/** The text of one table row, tags stripped. */
function rowText(html: string, itemId: string): string {
  const row = new RegExp(`<tr data-merge-item="${itemId}">(.*?)</tr>`).exec(html)?.[1] ?? "";
  return row
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** The text of one head card, tags stripped. */
function cardText(html: string, itemId: string): string {
  const card =
    new RegExp(`<section class="card merge-head" data-merge-head="${itemId}"(.*?)</section>`).exec(
      html,
    )?.[1] ?? "";
  return card
    .replace(/^[^>]*>/, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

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

  test("two repositories: three queued issues in order, and one repository without the queue", () => {
    const snapshot = twoRepositories();
    expect(statusIntegrity(snapshot)).toEqual([]);
    const html = page(snapshot);
    expect(html).toContain('<h1 class="sr-only">Merge queue</h1>');
    const platform = html.indexOf(">acme/platform</span>");
    const web = html.indexOf(">acme/web</span>");
    expect(platform).toBeGreaterThan(-1);
    expect(web).toBeGreaterThan(platform);
    const queued = html.slice(platform, web);
    expect(queued).toContain("Merge queue on");
    expect(queued).toContain("Re-check: CI only");
    expect(queued.indexOf("ENG-101")).toBeLessThan(queued.indexOf("ENG-102"));
    expect(queued.indexOf("ENG-102")).toBeLessThan(queued.indexOf("ENG-107"));
    expect(rowText(html, "ENG-101")).toBe("");
    expect(cardText(html, "ENG-101")).toBe(
      "ENG-101 Audit log model #412 Waiting for CI · 4 of 6 checks mergeable(ENG-101) = false · waiting on ci Merge queue on Re-check: CI only Branch updated onto main 9f1c2ab. CI 4 of 6 checks done.",
    );
    expect(rowText(html, "ENG-102")).toBe(
      "2 ENG-102 CSV / JSON formatters #415 35m Queued Starts when #412 merges",
    );
    expect(rowText(html, "ENG-107")).toContain(
      "3 ENG-107 Fix export timezone #418 10m Queued Starts when #415 merges · Bug rule: Closeout checks it again after its branch update",
    );
    const green = html.slice(web);
    expect(green).toContain("Merge each when green");
    expect(green).toContain("each pull request merges when green");
    expect(green).not.toContain('<th class="run-cell">#</th>');
    expect(rowText(html, "ENG-120")).toStartWith("ENG-120 Landing copy");
    expect(html).toContain('href="https://github.com/acme/web/pull/31"');
  });

  test("groups CI waits before ready entries and counts the merging head", () => {
    const snapshot = twoRepositories();
    snapshot.mergeQueue = snapshot.mergeQueue.slice(0, 3);
    snapshot.mergeQueue[0]!.steps = steps("done");
    snapshot.items[0]!.mergePhase = "merging";
    for (const [id, passed, minutes] of [
      ["ENG-150", 4, 9],
      ["ENG-151", 1, 2],
    ] as const) {
      snapshot.items.push({ ...item(id, "Work in CI", "acme/platform", 422), mergePhase: "ci" });
      const wait = entry(id, "acme/platform", null, "ci", minutes);
      snapshot.mergeQueue.push({
        ...wait,
        ciWait: { head: null, startedAt: wait.acceptedAt, checks: [], passed, total: 7 },
      });
    }
    const html = page(snapshot);
    expect(html).toContain("2 waiting for CI · 2 ready · 1 merging");
    expect(html.indexOf("Closeout accepted, GitHub checks still running")).toBeLessThan(
      html.indexOf("CI green, merging in order"),
    );
    expect(rowText(html, "ENG-150")).toContain("4 of 7 9 min");
    expect(rowText(html, "ENG-151")).toContain("1 of 7 2 min");
    expect(html.indexOf('data-merge-item="ENG-102"')).toBeLessThan(
      html.indexOf('data-merge-item="ENG-107"'),
    );
    snapshot.mergeQueue.splice(3);
    expect(page(snapshot)).not.toContain("Closeout accepted, GitHub checks still running");
  });

  test("the head of a queue is a card with one tile per step, the rest a table", () => {
    const snapshot = twoRepositories();
    snapshot.mergeQueue[0]!.steps = steps("done", "run", "wait");
    const html = page(snapshot);
    const platform = html.slice(
      html.indexOf(">acme/platform</span>"),
      html.indexOf(">acme/web</span>"),
    );
    expect(platform.match(/data-merge-head=/g)).toHaveLength(1);
    expect(platform.match(/data-merge-step=/g)).toHaveLength(3);
    expect(platform).toContain('<span class="text-state-ok" aria-hidden="true">✓</span>');
    expect(platform.match(/aria-hidden="true">◌</g)).toHaveLength(2);
    expect(platform.match(/<tr data-merge-item=/g)).toHaveLength(2);
    expect(cardText(html, "ENG-101")).toContain("step 2 detail 2");
    expect(cardText(html, "ENG-101")).toContain("= false · waiting on ci");
  });

  test("a head whose steps are all done is merging", () => {
    const snapshot = twoRepositories();
    snapshot.mergeQueue[0]!.steps = steps("done", "done");
    expect(cardText(page(snapshot), "ENG-101")).toContain("mergeable(ENG-101) = true · merging");
  });

  test("a repository with no queue and one entry shows its card and no table", () => {
    const snapshot = twoRepositories();
    snapshot.mergeQueue = snapshot.mergeQueue.filter((waiting) => waiting.itemId !== "ENG-121");
    const html = page(snapshot);
    const web = html.slice(html.indexOf(">acme/web</span>"));
    expect(cardText(html, "ENG-120")).toStartWith(
      "ENG-120 Landing copy #31 Waiting for CI mergeable(ENG-120) = false",
    );
    expect(web).not.toContain("<table");
    expect(web).not.toContain("No pull requests waiting.");
  });

  test("an issue waiting on review approval holds no place and says why", () => {
    const html = page(twoRepositories());
    expect(rowText(html, "ENG-121")).toBe(
      "ENG-121 Footer links #32 2h 5m Waiting for review Waiting for an approving review on #32. It merges once approved and green",
    );
    const queued = twoRepositories();
    queued.mergeQueue[0] = entry("ENG-101", "acme/platform", null, "review", 3);
    expect(rowText(page(queued), "ENG-101")).toStartWith("– ENG-101");
  });

  test("an issue back with the agent, and the pull requests merged today", () => {
    const html = page(twoRepositories());
    const done = html.slice(html.indexOf("<h3>Done and stopped</h3>"));
    expect(html.indexOf("<h3>Done and stopped</h3>")).toBeLessThan(
      html.indexOf(">acme/web</span>"),
    );
    expect(done.indexOf("ENG-130")).toBeLessThan(done.indexOf("ENG-99"));
    expect(done).toContain('<span class="st warn">Merge conflict · sent back to the agent</span>');
    expect(done).toContain("The branch update conflicted 30m ago.");
    expect(done).toContain('<span class="st merged">Merged</span>');
    expect(done).toContain("Merged 2h ago.");
    expect(done).toContain('aria-label="Pull request 405"');
  });

  test("a repository with only finished work shows no table", () => {
    const snapshot = twoRepositories();
    snapshot.mergeQueue = snapshot.mergeQueue.filter(
      (waiting) => waiting.repository === "acme/web",
    );
    const html = page(snapshot);
    const platform = html.slice(
      html.indexOf(">acme/platform</span>"),
      html.indexOf(">acme/web</span>"),
    );
    expect(platform).toContain("No pull requests waiting.");
    expect(platform).not.toContain("<table");
  });

  test("a task with no known repository is under its own last section, not a repository name", () => {
    const snapshot = twoRepositories();
    snapshot.mergeQueue.push(entry("ENG-131", null, null, "ci", 1));
    snapshot.items.push(item("ENG-131", "Lost repository", "acme/platform", 421));
    expect(resource(snapshot).entries.at(-1)?.repository).toBeNull();
    const html = page(snapshot);
    const lost = html.slice(html.indexOf(">Repository not known</span>"));
    expect(html.indexOf(">Repository not known</span>")).toBeGreaterThan(
      html.indexOf(">acme/web</span>"),
    );
    expect(lost).toContain("Paws has no repository for these tasks.");
    expect(lost).not.toContain("Merge queue on");
    expect(rowText(html, "ENG-131")).toStartWith("– ENG-131 Lost repository");
    expect(html).not.toContain(">unknown<");
  });

  test("the empty state", () => {
    const snapshot = twoRepositories();
    snapshot.mergeQueue = [];
    snapshot.mergeHistory = [];
    expect(page(snapshot)).toContain(
      '<p>Nothing is waiting to merge.</p><p class="muted">Pull requests appear here once Closeout accepts them.</p>',
    );
    expect(resource(snapshot).entries).toHaveLength(0);
  });

  test("detail columns hide on phones", () => {
    const html = page(twoRepositories());
    for (const heading of ["Waiting", "Detail"])
      expect(html).toContain(`<th class="run-cell hide-phone">${heading}</th>`);
    for (const heading of ["#", "Issue", "PR", "Step"])
      expect(html).toContain(`<th class="run-cell">${heading}</th>`);
  });

  test("groups entries into lanes titled by person and project, in lane order", () => {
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
    const titles = [...html.matchAll(/<h2 id="[^"]*" class="min-w-0 break-words">([^<]*)<\/h2>/g)];
    expect(titles.map((match) => match[1])).toEqual([
      "Aisha Khan · Audit log export",
      "Ben Ode · No project",
      "Aisha Khan · Audit log export",
    ]);
    const ben = html.slice(html.indexOf("Ben Ode · No project"), html.indexOf(">acme/web</span>"));
    expect(ben).toContain(">acme/platform</span>");
    expect(ben.indexOf("ENG-140")).toBeLessThan(ben.indexOf("ENG-141"));
    expect(ben).not.toContain("ENG-101");
  });

  test("each state renders its label", () => {
    const snapshot = twoRepositories();
    snapshot.mergeQueue[0]!.steps = steps("done", "done");
    snapshot.mergeQueue[1] = {
      ...entry("ENG-102", "acme/platform", 2, "ci", 35),
      steps: steps("done", "done"),
    };
    snapshot.mergeQueue[2]!.after = { itemId: "ENG-102", files: ["src/export/csv.ts"] };
    const html = page(snapshot);
    expect(cardText(html, "ENG-101")).toContain("#412 Merging · batch of 2");
    expect(rowText(html, "ENG-102")).toContain("Merging · batch of 2");
    expect(rowText(html, "ENG-107")).toContain("After ENG-102: both change csv.ts");
    expect(rowText(html, "ENG-120")).toContain("Waiting for CI");
    expect(html).toContain('<h2 id="merge-lane-');
    expect(html.match(/\[&_\.st\]:whitespace-normal/g)).toHaveLength(3);
    snapshot.mergeQueue[0]!.steps = steps("done", "run");
    expect(cardText(page(snapshot), "ENG-101")).toContain("Waiting for CI · 4 of 6 checks");
    expect(html).toContain("Merge conflict · sent back to the agent");
    snapshot.mergeHistory![1]!.reason = "ci_failed";
    expect(page(snapshot)).toContain("CI failed · sent back to the agent");
  });

  test("My lanes shows only the lanes of the signed-in member", () => {
    const snapshot = twoRepositories();
    snapshot.items.push({ ...item("ENG-140", "Ben's fix", "acme/web", 430), owner: "Ben Ode" });
    snapshot.mergeQueue.push(entry("ENG-140", "acme/web", null, "ci", 4, GREEN));
    const owners = Object.fromEntries(
      snapshot.items.map((each) => [each.id, each.owner === "Ben Ode" ? "ben" : "aisha"]),
    );
    const all = page(snapshot, { filter: "all", userId: "ben" }, owners);
    expect(all).toContain('data-merge-lanes="all" aria-pressed="true">All lanes</button>');
    expect(all).toContain("ENG-101");
    const mine = page(snapshot, { filter: "mine", userId: "ben" }, owners);
    expect(mine).toContain('data-merge-lanes="mine" aria-pressed="true">My lanes</button>');
    expect(mine.match(/data-merge-lane=/g)).toHaveLength(1);
    expect(mine).toContain("Ben Ode · Audit log export");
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
    expect(page(snapshot)).toContain("data-merge-search />");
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
    expect(search("AUDIT-ROWS")).toContain('data-merge-head="ENG-101"');
    expect(search("paws/audit-rows")).not.toContain("ENG-102");
    expect(search("paws/ENG-12")).toContain('data-merge-item="ENG-121"');
  });

  test("a search matches the pull request title and state", () => {
    const snapshot = twoRepositories();
    snapshot.items[0]!.pr = { ...snapshot.items[0]!.pr!, title: "Store audit rows", state: "open" };
    const search = (query: string) => page(snapshot, { filter: "all", userId: null, query });
    expect(search("store AUDIT")).toContain('data-merge-head="ENG-101"');
    expect(search("store audit")).not.toContain("ENG-102");
    expect(search("open")).toContain('data-merge-head="ENG-101"');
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

import { describe, expect, test } from "bun:test";
import type { MergeSettingsView } from "../merge-settings";
import {
  ciFixProblem,
  conflictProneProblem,
  mergeSettingsBody,
  mergeSettingsRequest,
  renderMergeSettings,
  renderMergeChrome,
} from "./merge-settings";
import { parseRoute } from "./route";
import { WORKSPACE_PAGES } from "./settings-pages";

function data(): MergeSettingsView {
  return {
    default: { order: "queue", mainMoved: "overlap" },
  };
}

/** What the server still sends for repository merge settings, which the page ignores. */
const REPOSITORY_SETTINGS = {
  repositories: {
    "acme/app": { packages: ["apps/*"], reviewApps: ["review-bot"], suggestedFindings: false },
  },
  highRiskPaths: [{ repository: "acme/app", paths: ["src/auth/**"] }],
  highRiskRepositories: [
    {
      repository: "acme/app",
      paths: ["src/auth/**"],
      file: { state: "present", commit: "a".repeat(40), paths: ["infra/**"] },
    },
  ],
  ignoredComments: [
    {
      repository: "acme/app",
      ignoreCommentBots: ["codecov[bot]"],
      ignoreCommentMarkers: ["<!-- deploy-security-proof -->"],
    },
  ],
  parallelFiles: [{ repository: "acme/app", paths: ["src/index.ts"] }],
};
const REPOSITORY_KEYS = [
  ...Object.keys(REPOSITORY_SETTINGS),
  "packages",
  "reviewApps",
  "suggestedFindings",
  "ignoreCommentBots",
  "ignoreCommentMarkers",
];

describe("Settings → Merging", () => {
  test("is a workspace page after Agents", () => {
    expect(WORKSPACE_PAGES.map((page) => page.id).indexOf("merging")).toBe(1);
    expect(parseRoute("/workspace/merging")).toEqual({ view: "workspace", page: "merging" });
  });

  test("gives workspace defaults two labelled settings rows", () => {
    const html = renderMergeSettings({ data: data(), busy: null, error: null, saved: false });
    expect(html).toContain('<h2 class="ds-settings-section">Merge order</h2>');
    expect(html.match(/class="ds-setting"/g)).toHaveLength(2);
    expect(html).toContain("Used by every project.");
    for (const gone of ["Workspace default", "Projects", "Issue rules", "issue rule"])
      expect(html).not.toContain(gone);
    expect(html).not.toContain("inherit");
    expect(html).toContain("“Require branches to be up to date” rule off");
  });

  test("offers the GitHub merge queue only when a repository has one", () => {
    const render = (view: Partial<MergeSettingsView>) =>
      renderMergeSettings({ data: { ...data(), ...view }, busy: null, error: null, saved: false });
    const without = render({ githubQueue: { repositories: [] } });
    expect(without).not.toContain('value="github-queue"');
    expect(render({ githubQueue: null, githubQueueError: "Paws could not check." })).toContain(
      "Paws could not check.",
    );
    expect(render({})).not.toContain('value="github-queue"');
    const offered = render({ githubQueue: { repositories: ["acme/platform"] } });
    expect(offered).toContain(
      '<option value="github-queue" >Add to the GitHub merge queue</option>',
    );
    // A level that already uses it keeps it, and says the repositories fall back.
    const kept = render({
      default: { order: "github-queue", mainMoved: "ci" },
      githubQueue: { repositories: [] },
    });
    expect(kept).toContain('<option value="github-queue" selected>');
    expect(kept).toContain("No configured repository has a GitHub merge queue");
    const help = render({
      default: { order: "github-queue", mainMoved: "ci" },
      githubQueue: { repositories: ["acme/platform"] },
    });
    expect(help).toContain("GitHub&#x27;s merge queue on acme/platform.");
  });

  test("says where GitHub's up-to-date rule makes overlap-only updates fall back", () => {
    const html = renderMergeSettings({
      data: { ...data(), upToDateRule: ["acme/platform"] },
      busy: null,
      error: null,
      saved: false,
    });
    expect(html).toContain(
      "GitHub requires branches to be up to date in acme/platform, so merges there always update the branch and wait for CI.",
    );
  });

  test("says why high-risk approval is off on a Paws without an https link", () => {
    const off = renderMergeSettings({
      data: {
        ...data(),
        riskGate: { on: false, reason: "The risk gate is off: set PAWS_PUBLIC_URL." },
      },
      busy: null,
      error: null,
      saved: false,
    });
    expect(off).toContain("High-risk approval");
    expect(off).toContain("The risk gate is off: set PAWS_PUBLIC_URL.");
    const on = renderMergeSettings({
      data: { ...data(), riskGate: { on: true } },
      busy: null,
      error: null,
      saved: false,
    });
    expect(on).toContain("waits for an approval on its issue page in Paws");
    expect(
      renderMergeSettings({ data: data(), busy: null, error: null, saved: false }),
    ).not.toContain("High-risk approval");
  });

  test("saves project lanes but no retired rules, with the CSRF token", async () => {
    let sent: { url: string; init: RequestInit } | null = null;
    const fake = (async (url: URL, init: RequestInit) => {
      sent = { url: String(url), init };
      return Response.json(JSON.parse(String(init.body)));
    }) as unknown as typeof fetch;
    const old = {
      ...data(),
      projects: { "p-paws": { lane: "repository" as const } },
      rules: [{ label: "Bug" }],
    };
    const body = mergeSettingsBody(old);
    expect(await mergeSettingsRequest("http://127.0.0.1:8787", "PUT", body, "csrf", fake)).toEqual(
      body,
    );
    expect(sent!.url).toBe("http://127.0.0.1:8787/api/settings/merging");
    expect(JSON.parse(String(sent!.init.body))).toEqual({
      default: data().default,
      projects: old.projects,
    });
    expect((sent!.init.headers as Record<string, string>)["x-paws-csrf"]).toBe("csrf");
  });

  test("Repository settings: no per-repository controls, a pointer to paws.yaml, none saved", async () => {
    const view = { ...data(), ...REPOSITORY_SETTINGS } as MergeSettingsView;
    const html = renderMergeSettings({ data: view, busy: null, error: null, saved: false });
    expect(html).toContain(
      '<p class="ds-hint" id="merge-repository-settings">Repository merge settings live in <span class="mono">merge:</span> in each repository\'s <span class="mono">.agents/paws.yaml</span>.</p>',
    );
    for (const gone of [
      "High-risk paths",
      "Ignored PR comments",
      "Repositories and projects",
      "Package roots",
      "Review GitHub App",
      "Suggested findings",
      "Add repository",
      "acme/app",
      "<textarea",
      'name="repo-',
      'name="risk-',
      'name="ignore-',
      'name="hot-hold"',
    ])
      expect(html).not.toContain(gone);

    let sent: Record<string, unknown> | null = null;
    const fake = (async (_url: URL, init: RequestInit) => {
      sent = JSON.parse(String(init.body)) as Record<string, unknown>;
      return Response.json({ ...sent, ...REPOSITORY_SETTINGS });
    }) as unknown as typeof fetch;
    await mergeSettingsRequest(
      "http://127.0.0.1:8787",
      "PUT",
      mergeSettingsBody(view),
      "csrf",
      fake,
    );
    expect(sent!).toEqual({ default: data().default });
    const json = JSON.stringify(sent);
    for (const key of REPOSITORY_KEYS) expect(json).not.toContain(`"${key}"`);
    const chrome = renderMergeChrome({ data: view, busy: null, error: null, saved: true });
    expect(chrome).toContain("Merging settings saved.");
    expect(chrome).toContain('type="submit" form="merge-settings-form"');
    expect(chrome).toContain('type="reset" form="merge-settings-form"');
  });

  test("Pull request comments: the wait is editable and saved; an engine without it leaves it out", () => {
    const view = { ...data(), commentWait: { quietSeconds: 90, maxWaitSeconds: 600 } };
    const html = renderMergeSettings({ data: view, busy: null, error: null, saved: false });
    expect(html).toContain("<h3>Pull request comments</h3>");
    expect(html).toContain('name="comment-quiet" type="number"');
    expect(html).toContain('value="90"');
    expect(html).toContain('name="comment-max" type="number"');
    expect(html).toContain('value="600"');
    expect(mergeSettingsBody(view).commentWait).toEqual({ quietSeconds: 90, maxWaitSeconds: 600 });

    const without = renderMergeSettings({ data: data(), busy: null, error: null, saved: false });
    expect(without).not.toContain("Pull request comments");
    expect(mergeSettingsBody(data())).not.toHaveProperty("commentWait");
  });

  test("Pull request checks: CI fix attempts follow Pull request comments, 3 when missing", () => {
    const view = { ...data(), commentWait: { quietSeconds: 90, maxWaitSeconds: 600 } };
    const ciFix = { attempts: 3, stored: 3 };
    const html = renderMergeSettings({ data: view, busy: null, error: null, saved: false, ciFix });
    expect(html).toContain("<h3>Pull request checks</h3>");
    expect(html.indexOf("<h3>Pull request comments</h3>")).toBeLessThan(
      html.indexOf("<h3>Pull request checks</h3>"),
    );
    expect(html).toContain('<label for="merge-ci-fix-attempts">CI fix attempts</label>');
    expect(html).toMatch(
      /name="merge-ci-fix-attempts" type="number"[^>]*min="0" max="10"[^>]*value="3"/,
    );
    expect(html).toContain("With 0, Paws asks in Linear on the first failure.");
    expect(html).not.toContain('aria-invalid="true"');
    expect(mergeSettingsBody(view)).not.toHaveProperty("merge");

    const invalid = renderMergeSettings({
      data: data(),
      busy: null,
      error: null,
      saved: false,
      ciFix: { attempts: 11, stored: 3 },
    });
    expect(invalid).toContain('aria-invalid="true"');
    expect(invalid).toContain("CI fix attempts: enter a whole number from 0 to 10.");
    expect(ciFixProblem(0)).toBeNull();
    for (const attempts of [11, -1, 1.5, NaN])
      expect(ciFixProblem(attempts)).toBe("CI fix attempts: enter a whole number from 0 to 10.");

    const failed = renderMergeSettings({
      data: data(),
      busy: null,
      error: null,
      saved: false,
      ciFix: { error: "CI fix attempts could not be loaded. Reload to try again." },
    });
    expect(failed).toContain("<h3>Pull request checks</h3>");
    expect(failed).toContain("CI fix attempts could not be loaded.");
    expect(failed).not.toContain('name="merge-ci-fix-attempts"');
    expect(
      renderMergeSettings({ data: data(), busy: null, error: null, saved: false }),
    ).not.toContain("Pull request checks");
  });
});

test("Merging renders and submits the opt-in high-risk switch", () => {
  for (const enabled of [false, true]) {
    const view = { ...data(), autoApproveHighRisk: enabled, riskGate: { on: true } };
    const html = renderMergeSettings({ data: view, busy: null, error: null, saved: false });
    expect(html).toContain("Let high-risk changes through when both reviews are clean");
    const input = html.match(/<input[^>]*name="auto-approve-high-risk"[^>]*>/)?.[0];
    expect(input).toContain('role="switch"');
    expect(input).toContain('aria-describedby="auto-approve-high-risk-help"');
    expect(input?.includes(" checked")).toBe(enabled);
    expect(html).toContain("High-risk approval");
    expect(html).toContain("Closeout accepted the exact commit");
    expect(mergeSettingsBody(view).autoApproveHighRisk).toBe(enabled);
  }
});

test("automatic high-risk approval is disabled while the risk gate is off", () => {
  const html = renderMergeSettings({
    data: {
      ...data(),
      autoApproveHighRisk: true,
      riskGate: { on: false, reason: "HTTPS public URL required" },
    },
    busy: null,
    error: null,
    saved: false,
  });
  expect(html).toMatch(/<input[^>]*disabled[^>]*name="auto-approve-high-risk"[^>]*checked/);
  expect(html).toContain("Turn on the risk gate before changing this setting.");
});

describe("Conflict-prone files", () => {
  const file = (path: string, conflicts: number) => ({
    repository: "acme/platform",
    path,
    conflicts,
    items: ["PAS-1"],
  });
  const render = (hotFiles: MergeSettingsView["hotFiles"]) =>
    renderMergeSettings({ data: { ...data(), hotFiles }, busy: null, error: null, saved: false });

  test("explains the list and puts a held file first with links to the items", () => {
    const html = render([
      file("src/busy.ts", 5),
      { ...file("src/held.ts", 1), holds: [{ held: "PAS-3", holder: "PAS-2" }] },
    ]);
    expect(html).toContain(
      "These files caused merge conflicts in the last 7 days. Paws starts only one item at a time that changes them, so the next one doesn't hit the same conflict.",
    );
    expect(html).not.toContain("Read-only");
    expect(html.indexOf("src/held.ts")).toBeLessThan(html.indexOf("src/busy.ts"));
    expect(html).toContain(
      'Holding <a class="lin-id" href="/issues/PAS-3">PAS-3</a> until <a class="lin-id" href="/issues/PAS-2">PAS-2</a> merges',
    );
    expect(html).toContain('<a class="lin-id" href="/issues/PAS-1">PAS-1</a>');
    expect(html).toContain("1 conflict in 7 days");
    expect(html).toContain("5 conflicts in 7 days");
    expect(html).not.toContain("Show all");
  });

  test("shows ten files and a toggle for the rest", () => {
    const html = render(
      Array.from({ length: 12 }, (_, index) => file(`src/f${index}.ts`, 12 - index)),
    );
    expect(html).toContain("<summary>Show all 12</summary>");
    expect(html.indexOf("src/f9.ts")).toBeLessThan(html.indexOf("Show all"));
    expect(html.indexOf("src/f10.ts")).toBeGreaterThan(html.indexOf("Show all"));
  });

  test("a not-held file is greyed with no toggle, and a migration journal has a note", () => {
    const html = render([
      { ...file("src/index.ts", 4), held: false, holds: [{ held: "PAS-3", holder: "PAS-2" }] },
      { ...file("src/db/drizzle-pg/meta/_journal.json", 2), held: true },
    ]);
    expect(html).not.toContain('name="hot-hold"');
    expect(html).not.toContain("Hold work that changes this file");
    expect(html).toContain(
      '<li class="hot-file opacity-60"><code>src/index.ts</code><span class="sub">acme/platform · 4 conflicts in 7 days</span><span class="row wrap"><a class="lin-id" href="/issues/PAS-1">PAS-1</a></span><span class="sub">Not held</span></li>',
    );
    expect(html).not.toContain("Holding");
    expect(html).toContain(
      '<a class="lin-id" href="/issues/PAS-1">PAS-1</a></span><p class="sub">Migrations made side by side need a manual rebase</p>',
    );
  });

  test("says nothing is held back without conflicts", () => {
    expect(render([])).toContain(
      "No file reached 2 conflicts in the last 7 days, so nothing is held back.",
    );
  });

  const rule = { overlapHold: true, conflictProneAfter: 3, conflictProneDays: 14 };
  const ruled = (view: Partial<MergeSettingsView>, field?: string, error?: string) =>
    renderMergeSettings({
      data: { ...data(), ...rule, ...view },
      busy: null,
      error: error ?? null,
      ...(field ? { field } : {}),
      saved: false,
    });

  test("the hold switch and the rule render with a list, an empty list and no list", () => {
    for (const hotFiles of [[file("src/index.ts", 3)], [], undefined]) {
      const html = ruled(hotFiles ? { hotFiles } : {});
      expect(html).toContain(
        '<input type="checkbox" name="overlap-hold" aria-describedby="merge-overlap-hold-help" checked> Hold work that changes conflict-prone files</label>',
      );
      expect(html).toContain(
        "On, a restart that changes one of these files waits until the other work on it has merged. Off, it does not wait for these files and is rebased if it conflicts.",
      );
      expect(html).toContain(
        '<label for="merge-conflict-prone-after">Conflicts before a file holds work</label>',
      );
      expect(html).toMatch(/id="merge-conflict-prone-after"[^>]*min="1" max="20"[^>]*value="3"/);
      expect(html).toContain(
        '<label for="merge-conflict-prone-days">Counted over the last (days)</label>',
      );
      expect(html).toMatch(/id="merge-conflict-prone-days"[^>]*min="1" max="30"[^>]*value="14"/);
      expect(html).toContain("These files caused merge conflicts in the last 14 days.");
    }
    expect(ruled({ hotFiles: [file("src/index.ts", 3)] })).toContain("3 conflicts in 14 days");
    expect(ruled({ hotFiles: [] })).toContain(
      "No file reached 3 conflicts in the last 14 days, so nothing is held back.",
    );
    expect(ruled({})).toContain("The conflict-prone files could not be listed.");
    expect(ruled({ overlapHold: false })).toContain(
      'aria-describedby="merge-overlap-hold-help"> Hold work that changes conflict-prone files',
    );
  });

  test("the save body carries the switch and both numbers", () => {
    expect(mergeSettingsBody({ ...data(), ...rule, overlapHold: false })).toMatchObject({
      overlapHold: false,
      conflictProneAfter: 3,
      conflictProneDays: 14,
    });
    for (const key of ["overlapHold", "conflictProneAfter", "conflictProneDays"])
      expect(mergeSettingsBody(data())).not.toHaveProperty(key);
  });

  test("an out-of-range number is named under its field and blocks the save", () => {
    expect(conflictProneProblem({ ...data(), ...rule })).toBeNull();
    for (const [view, field, max] of [
      [{ conflictProneAfter: 21 }, "conflictProneAfter", 20],
      [{ conflictProneAfter: NaN }, "conflictProneAfter", 20],
      [{ conflictProneDays: 0 }, "conflictProneDays", 30],
      [{ conflictProneDays: 1.5 }, "conflictProneDays", 30],
    ] as const) {
      const problem = conflictProneProblem({ ...data(), ...rule, ...view });
      expect(problem).toEqual({ field, error: `${field} must be a whole number from 1 to ${max}` });
      const html = ruled(view, problem!.field, problem!.error);
      const id =
        field === "conflictProneAfter" ? "merge-conflict-prone-after" : "merge-conflict-prone-days";
      const other =
        field === "conflictProneAfter" ? "merge-conflict-prone-days" : "merge-conflict-prone-after";
      expect(html).toContain(`aria-describedby="${id}-help ${id}-error" aria-invalid="true"`);
      expect(html).toContain(
        `<small class="err" id="${id}-error" role="alert">Must be a whole number from 1 to ${max}</small>`,
      );
      expect(html).not.toContain(`id="${other}-error"`);
      expect(
        renderMergeChrome({
          data: { ...data(), ...rule, ...view },
          busy: null,
          error: problem!.error,
          field,
          saved: false,
        }),
      ).toContain("Fix the field marked under Conflict-prone files.");
    }
  });
});

test("Linear session controls render saved choices and save only applicable minutes", () => {
  for (const sessionDone of ["pull_request", "ci_green", "settled"] as const) {
    const settings = { ...data(), sessionDone, sessionQuietMinutes: 17 };
    const html = renderMergeSettings({ data: settings, busy: null, error: null, saved: false });
    expect(html).toContain(`value="${sessionDone}" checked`);
    expect(html.includes('name="session-quiet"')).toBe(sessionDone === "settled");
    expect(mergeSettingsBody(settings)).toMatchObject({
      sessionDone,
      ...(sessionDone === "settled" ? { sessionQuietMinutes: 17 } : {}),
    });
    if (sessionDone !== "settled")
      expect(mergeSettingsBody(settings)).not.toHaveProperty("sessionQuietMinutes");
  }
  const settings = { ...data(), sessionDone: "settled" as const };
  expect(mergeSettingsBody(settings).sessionQuietMinutes).toBe(10);
  expect(renderMergeSettings({ data: settings, busy: null, error: null, saved: false })).toContain(
    'min="1" max="120" step="1" required value="10"',
  );
});

test("project lane overrides round trip and render as editable controls", () => {
  const value: MergeSettingsView = { ...data(), projects: { abc: { lane: "repository" } } };
  expect(mergeSettingsBody(value)).toEqual(value);
  const html = renderMergeSettings({ data: value, busy: null, error: null, saved: false });
  expect(html).toContain('<label for="project-lane-0">abc</label>');
  expect(html).toContain('<option value="repository" selected>Repository lane</option>');
});

test("a stored conflictChecks list shows no section and is not sent back", () => {
  const stored = Object.assign(data(), {
    conflictChecks: [{ repository: "acme/platform", ids: ["lint"] }],
  });
  const html = renderMergeSettings({ data: stored, busy: null, error: null, saved: false });
  expect(html).not.toContain("merge-conflict-checks");
  expect(html).not.toContain("Checks after a conflict fix");
  expect(html).not.toContain("conflict-checks-0");
  expect(mergeSettingsBody(stored)).not.toHaveProperty("conflictChecks");
});

describe("grouped by the decision they control", () => {
  const full: MergeSettingsView = {
    ...data(),
    lanes: ["project"],
    noProject: "own",
    parallel: 3,
    riskGate: { on: false, reason: "The risk gate is off: set PAWS_PUBLIC_URL." },
    autoApproveHighRisk: false,
    projects: {},
    commentWait: { quietSeconds: 60, maxWaitSeconds: 300 },
    sessionDone: "settled",
    sessionQuietMinutes: 10,
    hotFiles: [],
    overlapHold: true,
    conflictProneAfter: 2,
    conflictProneDays: 7,
  };
  const render = (view: Partial<Parameters<typeof renderMergeSettings>[0]> = {}) =>
    renderMergeSettings({
      data: full,
      busy: null,
      error: null,
      saved: false,
      ciFix: { attempts: 3, stored: 3 },
      ...view,
    });
  const GROUPS = [
    ["merge-projects", "Project lanes", "No overrides"],
    ["merge-comment-wait", "Pull request comments", "Quiet 60 s, at most 300 s"],
    ["merge-pull-request-checks", "Pull request checks", "3 CI fix attempts (default)"],
    [
      "merge-session",
      "When Paws finishes the Linear session",
      "When CI is green and the pull request has been quiet for 10 minutes",
    ],
    ["merge-hot-files", "Conflict-prone files", "0 files"],
  ] as const;

  test("leads with the policy and High-risk approval, then closed named summaries", () => {
    const html = render();
    const first = html.indexOf("<details");
    for (const lead of ['id="default-order"', 'id="default-main"', 'id="merge-lanes"'])
      expect(html.indexOf(lead)).toBeLessThan(html.indexOf('id="merge-risk-gate"'));
    expect(html.indexOf('id="merge-risk-gate"')).toBeLessThan(first);
    expect(html).toContain('<h2 class="ds-settings-section">High-risk approval</h2>');
    expect(html.split("The risk gate is off: set PAWS_PUBLIC_URL.").length).toBe(2);
    for (const [id, title, summary] of GROUPS)
      expect(html).toContain(
        `<details class="ds-fold" id="${id}-group"><summary class="ds-setting"><h3${id === "merge-session" ? ' id="merge-session-title"' : ""}>${title}</h3><span class="ds-fold-value">${summary}`,
      );
    expect(html).not.toContain("Add repository");
    expect(html).toContain(
      '<details id="merge-add-project"><summary class="btn">Add project</summary>',
    );
  });

  test("says what the gate does when it is on and when both reviews may let a change through", () => {
    const on = render({ data: { ...full, riskGate: { on: true }, autoApproveHighRisk: true } });
    expect(on).toContain("before it joins the merge queue, unless both reviews are clean.");
    expect(on).not.toContain("Turn on the risk gate");
  });

  test("a rejected value opens the section that holds it", () => {
    const opened = (html: string) =>
      GROUPS.filter(([id]) =>
        html.includes(`<details class="ds-fold" id="${id}-group" open="">`),
      ).map(([id]) => id);
    expect(opened(render())).toEqual([]);
    expect(
      opened(
        render({
          error: "conflictProneDays must be a whole number from 1 to 30",
          field: "conflictProneDays",
        }),
      ),
    ).toEqual(["merge-hot-files"]);
    expect(opened(render({ ciFix: { attempts: 11, stored: 3 } }))).toEqual([
      "merge-pull-request-checks",
    ]);
    expect(
      opened(
        render({
          data: { ...full, sessionQuietMinutes: 0 },
          error: "Quiet for, minutes must be a whole number from 1 to 120.",
        }),
      ),
    ).toEqual(["merge-session"]);
  });
});

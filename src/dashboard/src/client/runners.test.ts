import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  agentCatalogMarkup,
  compareVersions,
  listedRunners,
  memberVmDeleteDialogMarkup,
  memberVmMarkup,
  memberVmMoveMarkup,
  memberVmPoolMarkup,
  memberVmSizeMarkup,
  runnerVmMarkup,
  type MemberVm,
  runnerActionsMarkup,
  runnerDetailMarkup,
  runnerHistoryMarkup,
  runnerRowMarkup,
  membersRunnersMarkup,
  runnerRailMarkup,
  runnerTallyMarkup,
  vmHostRailMarkup,
  vmHostRowMarkup,
  vmHostsMarkup,
  type VmHost,
  yourRunnersMarkup,
  runnerRunningMarkup,
  runnerSlotsLabel,
  type Runner,
  type RunningSession,
  type Usage,
  updatedLabel,
} from "./runners";
import { esc } from "./format";
import { hostEnrollmentCommand, RUNNER_RELEASES } from "./host-command";
import { parseRoute, routeHref } from "./route";

const now = 1_000_000_000;
const runner: Runner = {
  id: "01JRUNNER0000000000000000A",
  name: "build-box",
  ownerUserId: "owner",
  status: "active",
  metrics: {
    cpuPercent: 42.4,
    memoryTotalBytes: 16 * 1024 ** 3,
    memoryAvailableBytes: 4 * 1024 ** 3,
    load1: 0.5,
    load5: 0.25,
    load15: 0.125,
    diskTotalBytes: 100 * 1024 ** 3,
    diskFreeBytes: 40 * 1024 ** 3,
    reportedAt: now - 5_000,
  },
  os: { id: "ubuntu", version: "24.04" },
  version: "1.2.0",
  idle: true,
  codingAgents: [{ agent: "claude", current: "1", pending: null, reportedAt: now }],
  agents: [{ agent: "claude", state: "signed-in" }],
};
/** The single status line under the runner name, without its glyph. */
function statusLine(html: string): string | undefined {
  return /<p class="runner-status"><span class="runner-glyph".*?<\/svg><\/span>(.*?)<\/p>/.exec(
    html,
  )?.[1];
}

/** One gauge's markup, from its `data-gauge` wrapper to the closing tag. */
function gauge(html: string, name: string): string {
  return (
    new RegExp(`<div class="runner-gauge" data-gauge="${name}"[^>]*>(?:(?!</div>).)*</div>`).exec(
      html,
    )?.[0] ?? ""
  );
}

const view = {
  now,
  serverVersion: "1.2.0",
  policy: {
    ownerUserId: "owner",
  },
  userId: "owner",
  role: "admin",
  busy: false,
};

describe("fix slots setting", () => {
  const fixRunner = { ...runner, slots: { used: 0, total: 3 } };
  test("the owner or an admin edits the saved value; others read it", () => {
    const owner = runnerDetailMarkup(fixRunner, {
      ...view,
      role: "member",
      policy: { ownerUserId: "owner", fixSlots: 2 },
    });
    expect(owner).toContain("<h3>Slots kept for merge-queue fixes</h3>");
    expect(owner).toContain('aria-label="Slots kept for merge-queue fixes, from 0 to 3" value="2"');
    expect(owner).toContain("0 turns it off.");
    const admin = runnerDetailMarkup(fixRunner, { ...view, userId: "someone" });
    expect(admin).toContain('data-runner-fix-slots="01JRUNNER0000000000000000A"');
    expect(admin).toContain('value="1"');
    const member = runnerDetailMarkup(fixRunner, {
      ...view,
      userId: "someone",
      role: "member",
      policy: { ownerUserId: "owner", fixSlots: 0 },
    });
    expect(member).not.toContain("data-runner-fix-slots");
    expect(member).toContain("<h3>Slots kept for merge-queue fixes</h3><div>0<p");
  });
});

describe("priority setting", () => {
  test("an admin edits the saved value; a member reads it only when it isn't 0", () => {
    const admin = runnerDetailMarkup({ ...runner, priority: 20 }, view);
    expect(admin).toContain('data-runner-priority="01JRUNNER0000000000000000A"');
    expect(admin).toContain('name="priority" inputmode="numeric"');
    expect(admin).toContain('aria-label="Priority, from 0 to 100" value="20"');
    expect(admin).toContain("Higher runs first when several runners have a free slot.");
    expect(admin).toContain("<span>Priority 20</span>");
    const draft = runnerDetailMarkup(runner, {
      ...view,
      priorityDraft: "300",
      priorityError: "Choose 0 to 100.",
    });
    expect(draft).toContain('value="300"');
    expect(draft).toContain('<p role="alert" class="err">Choose 0 to 100.</p>');
    const member = { ...view, role: "member" };
    const preferred = runnerDetailMarkup({ ...runner, priority: 20 }, member);
    expect(preferred).not.toContain("data-runner-priority");
    expect(preferred).toContain("<h3>Priority</h3><div>Priority 20</div>");
    const plain = runnerDetailMarkup({ ...runner, priority: 0 }, member);
    expect(plain).not.toContain("Priority");
  });
  test("the list row shows a priority that isn't 0", () => {
    const row = { now, serverVersion: "1.2.0", latestRunnerVersion: null };
    expect(runnerRowMarkup({ ...runner, priority: 20 }, row)).toContain("Priority 20");
    expect(runnerRowMarkup({ ...runner, priority: 0 }, row)).not.toContain("Priority");
  });
});

test("the runner details show the test lane in use, and an admin sets its capacity", () => {
  const testLane = {
    cpus: 4,
    memoryGb: 8,
    capacity: { cpus: 14, memoryGb: 28.3, override: null },
  };
  const policy = { ownerUserId: "owner", testLane };
  const member = runnerDetailMarkup(runner, { ...view, role: "member", policy });
  expect(member).toContain(
    "<h3>Test capacity</h3><div><p>test lane: 4 of 14 CPUs, 8 of 28.3 GB in use</p></div>",
  );
  expect(member).not.toContain("data-runner-test-capacity");
  const admin = runnerDetailMarkup(runner, { ...view, policy });
  expect(admin).toContain('data-runner-test-capacity="01JRUNNER0000000000000000A"');
  expect(admin).toContain(
    'name="cpus" inputmode="decimal" size="4" aria-label="Test capacity CPUs" placeholder="14" value=""',
  );
});

describe("runner list rows", () => {
  const row = {
    now,
    serverVersion: "1.2.0",
  };

  test("a runner that refuses waiting work for its host config shows the warning", () => {
    const line = "goldbox can't take pmdroid/paws-app (not in its allowed repositories)";
    const warned = { ...runner, hostWarnings: [line] };
    expect(runnerRowMarkup(warned, row)).toContain(esc(line));
    expect(runnerRowMarkup(runner, row)).not.toContain("can&#39;t take");
  });

  const glyph = (html: string) =>
    /data-runner-glyph="(\w+)".*?<span class="sr-only">(.*?)<\/span>/.exec(html)?.slice(1);

  test("a row links to the runner and summarizes its state", () => {
    const html = runnerRowMarkup(
      { ...runner, ownerName: "Ada", slots: { used: 0, total: 4 } },
      row,
    );
    expect(html).toContain('href="/runners/01JRUNNER0000000000000000A"');
    expect(html).toContain('data-focus="open:01JRUNNER0000000000000000A">build-box</a>');
    expect(glyph(html)).toEqual(["idle", "Idle"]);
    expect(html).toContain('<span class="runner-facts">ubuntu 24.04 · Ada · Claude</span>');
    expect(html).toContain('title="0 of 4 slots in use">0/4 slots</span>');
    expect(html).toContain(">5s</span>");
    expect(html).toContain('<span class="mono">1.2.0</span>');
    expect(html).not.toContain("runner-note");
    expect(html).not.toContain("runner-price");
    expect(html).not.toContain("<dl");
  });

  test("a row lists the issues it runs, linked", () => {
    const running = ["ENG-7", "ENG-9"].map((identifier) => ({
      runId: identifier,
      identifier,
      title: "Work",
      phase: "working" as const,
      startedAt: now,
    }));
    const html = runnerRowMarkup({ ...runner, idle: false, running }, row);
    expect(glyph(html)).toEqual(["running", "Running 2"]);
    expect(html).toContain('<a href="/issues/ENG-7">ENG-7</a>, <a href="/issues/ENG-9">ENG-9</a>');
  });

  test("a row shows its monthly price only when prices are known", () => {
    const priced = { ...row, prices: new Map([[runner.id, 89]]) };
    expect(runnerRowMarkup(runner, priced)).toContain('role="cell">$89/mo</span>');
    const unset = { ...row, prices: new Map([[runner.id, null]]) };
    expect(runnerRowMarkup(runner, unset)).toMatch(/runner-price" role="cell"><[^>]+>—</);
    expect(runnerRowMarkup(runner, { ...row, prices: null })).not.toContain("runner-price");
  });

  test("each state has its own glyph and its words beside anything but idle and running", () => {
    const states: [Partial<Runner>, string, string, string | null][] = [
      [{ status: "paused" }, "paused", "Paused", '<span class="runner-state">Paused</span>'],
      [
        { status: "draining", idle: false },
        "draining",
        "Busy · Draining",
        '<span class="runner-state warn">Draining</span>',
      ],
      [{ status: "draining" }, "drained", "Drained", '<span class="runner-state ok">Drained'],
      [{ unhealthy: "EACCES" }, "offline", "Unhealthy", '<span class="runner-state bad">Unhealthy'],
      [
        { helpersUndelivered: true },
        "offline",
        "Not picking up helper commands",
        '<span class="runner-state bad">Not picking up',
      ],
      [{ idle: false }, "running", "Busy", null],
    ];
    for (const [patch, name, label, words] of states) {
      const html = runnerRowMarkup({ ...runner, ...patch }, row);
      expect(glyph(html)).toEqual([name, label]);
      if (words) expect(html).toContain(words);
      else expect(html).not.toContain("runner-state");
    }
  });

  test("a row flags offline hosts, paused status, signed-out agents and old versions", () => {
    const html = runnerRowMarkup(
      {
        ...runner,
        status: "paused",
        version: "1.1.0",
        metrics: { ...runner.metrics!, reportedAt: now - 5 * 60_000 },
        agents: [{ agent: "codex", state: "needs-sign-in" }],
        skills: [
          {
            name: "review",
            version: "1",
            installedVersion: null,
            state: "failed",
            error: "no space",
            reportedAt: now,
          },
        ],
      },
      row,
    );
    expect(glyph(html)).toEqual(["offline", "Offline · Paused"]);
    expect(html).toContain('<span class="runner-state bad">Offline</span>');
    expect(html).toContain('<span class="runner-state">Paused</span>');
    expect(html).toContain(
      '<a class="runner-note bad" href="/settings/agent-accounts">Codex needs sign-in</a>',
    );
    expect(html).toContain('<span class="runner-note bad">Skill install failed</span>');
    expect(html).toContain(
      '<span class="mono" data-runner-version-behind title="Older than the latest release, 1.2.0">1.1.0</span>',
    );
  });

  test("a runner on the installed version is highlighted when a newer release exists", () => {
    const latest = { ...row, latestRunnerVersion: "1.3.0" };
    expect(runnerRowMarkup(runner, latest)).toContain(
      'data-runner-version-behind title="Older than the latest release, 1.3.0">1.2.0</span>',
    );
    expect(runnerRowMarkup({ ...runner, version: "1.3.0" }, latest)).not.toContain(
      "data-runner-version-behind",
    );
    expect(runnerRowMarkup(runner, row)).not.toContain("data-runner-version-behind");
  });

  test("a row says how many queued items are pinned to the runner", () => {
    expect(runnerRowMarkup({ ...runner, pinned: 3 }, row)).toContain(
      '<span class="runner-note">3 items pinned here</span>',
    );
    expect(runnerRowMarkup({ ...runner, pinned: 1 }, row)).toContain(">1 item pinned here</span>");
    expect(runnerRowMarkup({ ...runner, pinned: 0 }, row)).not.toContain("pinned here");
    expect(runnerRowMarkup(runner, row)).not.toContain("pinned here");
  });

  const text = (html: string) => html.replace(/<[^>]+>/g, "").replace(/\s+/g, " ");
  const host: VmHost = {
    id: "01JRUNNER0000000000000000H",
    name: "vm-host",
    status: "active",
    online: true,
    slots: { used: 1, total: 2 },
    vm: { vcpus: 4, memoryGb: 8, diskGb: 60 },
    addedBy: "Ada",
  };

  test("a group lists its runners under one row of column names, and the tally adds them up", () => {
    const slots = { used: 2, total: 4 };
    const list: Runner[] = [
      { ...runner, slots },
      { ...runner, id: "01JRUNNER0000000000000000B", name: "box-b", slots },
      {
        ...runner,
        id: "01JRUNNER0000000000000000C",
        name: "box-c",
        slots: { used: 0, total: 2 },
        metrics: { ...runner.metrics!, reportedAt: now - 10 * 60_000 },
      },
    ];
    const group = yourRunnersMarkup(list, row);
    expect(group).toContain(
      '<h2 class="ds-group" id="yours-heading">Your runners<span class="ds-count">3</span></h2>',
    );
    expect(group.match(/data-runner-row=/g)).toHaveLength(3);
    expect(group.match(/>2\/4 slots</g)).toHaveLength(2);
    expect(group.match(/role="columnheader"/g)).toHaveLength(6);
    expect(group).toContain(">Version</span>");
    expect(group).not.toContain(">Price</span>");
    expect(text(runnerTallyMarkup(list, [], row))).toBe("2 online · 4/10 slots");
    const prices = new Map([
      [list[0]!.id, 89],
      [list[1]!.id, 10.5],
      [list[2]!.id, null],
    ]);
    expect(yourRunnersMarkup(list, { ...row, prices })).toContain(">Price</span>");
    expect(text(runnerTallyMarkup(list, [host], { ...row, prices }))).toBe(
      "3 online · 5/12 slots · $99.50/mo",
    );
    expect(runnerTallyMarkup([], [], row)).toBe("");
  });

  test("a VM host is a row with its slots and the issues of its VMs", () => {
    const issueVms = [
      {
        identifier: "ENG-7",
        title: "Work",
        provider: "host",
        state: "awake" as const,
        stateSince: now,
        failure: null,
        memberName: "Ada",
        hostRunnerName: "vm-host",
        spec: null,
      },
    ];
    const html = vmHostRowMarkup(host, { ...row, issueVms });
    expect(html).toContain(`data-vm-host="${host.id}"`);
    expect(glyph(html)).toEqual(["running", "Running 1"]);
    expect(html).toContain('<span class="runner-facts">VM host</span>');
    expect(html).toContain('title="1 of 2 VMs in use">1/2 slots</span>');
    expect(html).toContain('<a href="/issues/ENG-7">ENG-7</a>');
    const listed = vmHostRowMarkup(host, row, { ...runner, id: host.id, ownerName: "Ada" });
    expect(listed).toContain('<span class="runner-facts">ubuntu 24.04 · VM host · Ada · Claude');
    const offline = { ...host, online: false };
    expect(glyph(vmHostRowMarkup(offline, row))).toEqual(["offline", "Offline"]);
    expect(vmHostsMarkup([], { ...row, allowance: null })).toBe("");
    expect(vmHostsMarkup([], { ...row, allowance: 1 })).toContain(
      "You can run 1 issue at once in issue VMs",
    );
  });

  test("members' runners are one group ordered by owner, left out when there are none", () => {
    const list = ["Mara", "Ada"].map((ownerName, index) => ({
      ...runner,
      id: `01JRUNNER000000000000000${index}`,
      ownerName,
    }));
    const html = membersRunnersMarkup(list, row);
    expect(html.indexOf("Ada")).toBeLessThan(html.indexOf("Mara"));
    expect(html).toContain('<span class="ds-count">2</span>');
    expect(membersRunnersMarkup([], row)).toBe("");
  });

  describe("the side panel", () => {
    const rail = {
      ...row,
      manages: true,
      pauses: true,
      busy: false,
      prices: new Map([[runner.id, 89]]),
    };
    const busy: Runner = {
      ...runner,
      idle: false,
      slots: { used: 2, total: 4 },
      codingAgents: [{ agent: "claude", current: "2.0.55", pending: null, reportedAt: now }],
      metrics: { ...runner.metrics!, cpuCount: 8, cpuPercent: 95 },
      running: [
        {
          runId: "run-1",
          identifier: "ENG-7",
          title: "Parse <config>",
          phase: "working",
          startedAt: now - 28 * 60_000,
        },
        {
          runId: "run-2",
          identifier: "ENG-9",
          title: "Cache",
          phase: "working",
          startedAt: now,
          movable: false,
        },
      ],
    };

    test("shows state, capacity, price, host, agents and current issues", () => {
      const html = runnerRailMarkup(busy, rail);
      expect(html).toContain('<p class="runner-rail-status">Running 2 · seen 5s ago · 1.2.0</p>');
      const facts = Object.fromEntries(
        [...html.matchAll(/<dt>(.*?)<\/dt><dd>(.*?)<\/dd>/g)].map((match) => [
          match[1],
          match[2]!
            .replaceAll("</span><span>", "|")
            .replace(/<[^>]+>/g, " ")
            .trim(),
        ]),
      );
      expect(facts).toEqual({
        Capacity: "1 running · 1 waiting for this runner · 4 slots",
        Price: "$89/mo  Set in Costs › Settings",
        Host: "ubuntu 24.04|8 cores| CPU 95% , high  |mem 75%|disk 60%|load 0.50",
        Agents: "Claude 2.0.55",
        Current: "ENG-7  28m    ENG-9  wait",
      });
      expect(html).toContain('title="Parse &lt;config&gt;"');
      expect(html).toContain(`href="/runners/${runner.id}" data-focus="rail-open:${runner.id}"`);
    });

    test("offers Pause, Drain, Copy ID and Revoke access to admins, and Copy ID to everyone", () => {
      const labels = (html: string) =>
        [...html.matchAll(/<(?:button class="btn"[^>]*|summary[^>]*)>([^<]+)</g)].map(
          (match) => match[1],
        );
      expect(labels(runnerRailMarkup(runner, rail))).toEqual([
        "Pause",
        "Drain",
        "Copy ID",
        "Revoke access",
      ]);
      const reader = { ...rail, manages: false, pauses: false, prices: null };
      const html = runnerRailMarkup(runner, reader);
      expect(labels(html)).toEqual(["Copy ID"]);
      expect(html).not.toContain("Price");
      expect(html).toContain("Nothing running");
    });

    test("a VM host shows the size of its VMs and who added it", () => {
      const html = vmHostRailMarkup(host, rail);
      expect(html).toContain("4 vCPUs · 8 GB");
      expect(html).toContain("60 GB disk");
      expect(html).toContain('href="/workspace/issue-vms"');
      expect(html).toContain("<dt>Added by</dt><dd>Ada</dd>");
      expect(html).not.toContain("rail-open:");
      expect(vmHostRailMarkup(host, { ...rail, manages: false })).not.toContain("issue-vms");
    });
  });

  test("host warnings sit under the runner's name", () => {
    const html = runnerRowMarkup({ ...runner, hostWarnings: ["disk full"] }, row);
    const name = /<span class="runner-row-name" role="cell">(.*?)<\/span><span role="cell"/.exec(
      html,
    )?.[1];
    expect(name).toContain('<span class="runner-note">disk full</span>');
  });

  test("the list leaves out revoked runners", () => {
    const revoked = { ...runner, id: "01JRUNNER0000000000000000B", status: "revoked" as const };
    expect(listedRunners([runner, revoked]).map((entry) => entry.id)).toEqual([runner.id]);
  });

  test("a revoked runner without reports says so", () => {
    const html = runnerRowMarkup({ ...runner, status: "revoked", metrics: null }, row);
    expect(html).toContain('<span class="runner-state bad">Revoked</span>');
    expect(html).toContain('<span class="runner-seen" role="cell"><span class="runner-blank">—');
    expect(html).not.toContain("runner-note");
  });
  test("a runner below the minimum asks for an upgrade only while it is active and online", () => {
    const outdated = { ...row, minimumRunnerVersion: "0.1.84" };
    const upgrade = "Upgrade this runner to 0.1.84";
    expect(runnerRowMarkup({ ...runner, version: "0.1.83" }, outdated)).toContain(upgrade);
    expect(runnerRowMarkup({ ...runner, version: null }, outdated)).toContain(upgrade);
    expect(runnerRowMarkup({ ...runner, version: "0.1.84" }, outdated)).not.toContain(upgrade);
    expect(
      runnerRowMarkup({ ...runner, status: "revoked", version: "0.1.83" }, outdated),
    ).not.toContain(upgrade);
    expect(
      runnerRowMarkup({ ...runner, status: "paused", version: "0.1.83" }, outdated),
    ).not.toContain(upgrade);
    expect(
      runnerRowMarkup({ ...runner, version: "0.1.83", metrics: null }, outdated),
    ).not.toContain(upgrade);
  });
});

describe("runner execution history", () => {
  const entry: Usage = {
    commandId: "command-1",
    runnerId: runner.id,
    runnerName: runner.name,
    runId: "run-7",
    identifier: "ENG-7",
    title: "Parse config files",
    agent: "claude",
    resolvedModel: "claude-opus",
    purpose: "work",
    outcome: "success",
    startedAt: now - 125_000,
    endedAt: now,
  };

  test("lists each execution with its issue, agent, duration and outcome", () => {
    const html = runnerHistoryMarkup([
      entry,
      {
        ...entry,
        commandId: "command-2",
        runId: null,
        identifier: null,
        title: null,
        agent: null,
        resolvedModel: null,
        purpose: "check",
        outcome: null,
        endedAt: null,
      },
    ]);
    expect(html).toContain(
      '<a class="work-title" href="/issues/ENG-7"><span class="lin-id">ENG-7</span> Parse config files</a><p class="muted">Work</p>',
    );
    expect(html).toContain("claude-opus");
    expect(html).toContain("2m 5s");
    expect(html).toContain('<span class="runner-state outcome ok">Success</span>');
    expect(html).toContain('<td>Checks</td><td class="hide-phone">None</td>');
    expect(html).toContain('<span class="runner-state running">Running</span>');
  });

  test("the model line shows the entry's label", () => {
    const html = runnerHistoryMarkup([
      { ...entry, resolvedModel: "opus[1m]", modelLabel: "Opus 5.5 · 1M context" },
    ]);
    expect(html).toContain('<p class="muted">Opus 5.5 · 1M context</p>');
    expect(html).not.toContain("opus[1m]");
  });

  test("an unused runner has an empty history", () => {
    expect(runnerHistoryMarkup([])).toContain("has not executed any work yet");
  });
});

describe("what a runner is running now", () => {
  const working: RunningSession = {
    runId: "run-1",
    identifier: "ENG-7",
    title: "Parse <config> files",
    phase: "working",
    startedAt: now - 12 * 60_000,
  };
  const closeout: RunningSession = {
    runId: "run-2",
    identifier: "ENG-9",
    title: "Cache the token",
    phase: "closeout",
    startedAt: now - 75 * 60_000,
  };
  const row = {
    now,
    serverVersion: "1.2.0",
  };

  test("an idle runner shows nothing running", () => {
    expect(runnerRunningMarkup([], now)).toBe('<p class="muted">Nothing running</p>');
    expect(runnerRowMarkup({ ...runner, running: [] }, row)).toContain(
      '<span class="sr-only">Idle</span>',
    );
    expect(runnerDetailMarkup({ ...runner, running: [] }, view)).toContain(
      '<span class="runner-state ok">Idle</span>',
    );
  });

  test("a runner with one session links its issue to the issue page", () => {
    const html = runnerRunningMarkup([working], now);
    expect(html).toContain('aria-label="Running issues"');
    expect(html).toContain(
      '<a class="work-title" href="/issues/ENG-7"><span class="lin-id">ENG-7</span> Parse &lt;config&gt; files</a>',
    );
    expect(html).toContain("<span>Working</span>");
    expect(html).toContain(">12m</span>");
    expect(html).not.toContain("<button");
    expect(html).not.toContain("<input");
    const busy = { ...runner, idle: false, running: [working] };
    expect(runnerRowMarkup(busy, row)).toContain('<span class="sr-only">Running 1</span>');
    expect(runnerDetailMarkup(busy, view)).toContain(
      '<span class="runner-state running">Running 1</span>',
    );
    expect(runnerDetailMarkup(busy, view)).not.toContain("Busy");
  });

  test("a runner with two sessions lists both with their phases", () => {
    const html = runnerRunningMarkup([working, closeout], now);
    expect(html.match(/<li /g)).toHaveLength(2);
    expect(html.indexOf("ENG-7")).toBeLessThan(html.indexOf("ENG-9"));
    expect(html).toContain('href="/issues/ENG-9"');
    expect(html).toContain("<span>Closeout</span>");
    expect(html).toContain(">1h 15m</span>");
    expect(
      runnerRowMarkup({ ...runner, idle: false, running: [working, closeout] }, row),
    ).toContain('<span class="sr-only">Running 2</span>');
  });

  test("each phase has its label", () => {
    const labels = (["working", "closeout", "fixing", "merging"] as const).map((phase) =>
      runnerRunningMarkup([{ ...working, phase, startedAt: now - 1_000 }], now),
    );
    expect(labels.map((html) => />(Working|Closeout|Fixing|Merging)</.exec(html)?.[1])).toEqual([
      "Working",
      "Closeout",
      "Fixing",
      "Merging",
    ]);
    expect(labels[0]).toContain(">under a minute</span>");
  });

  test("admins can move a running session; members see no button", () => {
    const busy = {
      ...runner,
      idle: false,
      slots: { used: 2, total: 3 },
      running: [
        { ...working, movable: true, move: null },
        { ...closeout, movable: false, move: null },
      ],
    };
    const slotsOf = (role: string) =>
      /<section class="[^"]*" aria-labelledby="[^"]+-slots">.*?<\/section>/.exec(
        runnerDetailMarkup(busy, { ...view, userId: "someone", role }),
      )?.[0] ?? "";
    const admin = slotsOf("admin");
    // Only the session with a live lease can be handed over now.
    expect(admin.match(/data-session-move=/g)).toHaveLength(1);
    expect(admin).toContain(
      `<button class="btn" data-session-move="run-1" data-runner="${runner.id}" data-focus="move:run-1">Move to another runner</button>`,
    );
    const member = slotsOf("member");
    expect(member).not.toContain("<button");
    expect(member).not.toContain("Move to another runner");
  });

  test("a moving session says so, with the reason while no runner is eligible", () => {
    const moving = runnerRunningMarkup(
      [{ ...working, movable: true, move: { status: "moving", reason: null } }],
      now,
      undefined,
      { runnerId: runner.id, busy: false },
    );
    expect(moving).toContain(
      '<p class="slot-note" role="status"><b>Moving to another runner</b></p>',
    );
    expect(moving).not.toContain("<button");
    const waiting = runnerRunningMarkup(
      [
        {
          ...working,
          movable: false,
          move: { status: "waiting", reason: "Sign in to Claude on another runner." },
        },
      ],
      now,
      undefined,
      { runnerId: runner.id, busy: false },
    );
    expect(waiting).toContain(
      "<b>Moving to another runner</b> · Sign in to Claude on another runner.</p>",
    );
    expect(waiting).not.toContain("<button");
    const stayed = runnerRunningMarkup(
      [
        {
          ...working,
          movable: true,
          move: { status: "stayed", reason: "The runner did not answer in time." },
        },
      ],
      now,
      undefined,
      { runnerId: runner.id, busy: true },
    );
    expect(stayed).toContain("Not moved. The runner did not answer in time.");
    // It can be asked again, but not while another change is in flight.
    expect(stayed).toContain('data-focus="move:run-1" disabled>Move to another runner</button>');
  });

  describe("a draining runner", () => {
    const slotsOf = (html: string) =>
      /<section class="[^"]*" aria-labelledby="[^"]+-slots">.*?<\/section>/.exec(html)?.[0] ?? "";
    const draining = (running: RunningSession[]) => ({
      ...runner,
      status: "draining" as const,
      idle: running.length === 0,
      slots: { used: running.length, total: 4 },
      running,
    });
    const two = [
      { ...working, movable: true, move: null },
      { ...closeout, runId: "run-3", phase: "working" as const, movable: true, move: null },
    ];

    test("Move running work moves both sessions and the card ends Drained", () => {
      const before = slotsOf(runnerDetailMarkup(draining(two), view));
      expect(before).toContain("2 sessions still run here.");
      expect(before).toContain(
        `<button class="btn" data-runner-move-all="${runner.id}" data-focus="move-all:${runner.id}">Move running work</button>`,
      );
      expect(before).not.toContain("Drained");

      // Paws asked one move per session: the card counts them and offers nothing more to move.
      const moving = slotsOf(
        runnerDetailMarkup(
          draining(
            two.map((session) => ({ ...session, move: { status: "moving", reason: null } })),
          ),
          view,
        ),
      );
      expect(moving).toContain("<p><b>Moving 2 sessions</b></p>");
      expect(moving).not.toContain("data-runner-move-all");
      expect(moving.match(/Moving to another runner/g)).toHaveLength(2);

      // One landed on the second runner; the other is still on its way.
      const one = slotsOf(
        runnerDetailMarkup(
          draining([{ ...two[1]!, move: { status: "moving", reason: null } }]),
          view,
        ),
      );
      expect(one).toContain("<p><b>Moving 1 session</b></p>");
      expect(one).not.toContain("Drained");

      const drained = runnerDetailMarkup(draining([]), view);
      expect(slotsOf(drained)).toContain(
        '<div class="runner-drain-state" role="status"><span class="runner-state ok">Drained</span><p>Nothing runs here any more. It is safe to remove this runner.</p></div>',
      );
      expect(drained).toContain("<span>Drained</span>");
      expect(drained).not.toContain("Draining");
      expect(runnerRowMarkup(draining([]), row)).toContain(
        '<span class="runner-state ok">Drained</span>',
      );
      expect(runnerRowMarkup(draining(two), row)).toContain(
        '<span class="runner-state warn">Draining</span>',
      );
    });

    test("with no eligible runner the card shows the waiting count and reason, not Drained", () => {
      const reason = "Sign in to Claude on another runner.";
      const html = slotsOf(
        runnerDetailMarkup(
          draining(
            two.map((session) => ({
              ...session,
              movable: false,
              move: { status: "waiting" as const, reason },
            })),
          ),
          view,
        ),
      );
      expect(html).toContain(
        "<p><b>2 sessions waiting for another runner</b>. Each row says why.</p>",
      );
      expect(
        html.match(new RegExp(`<b>Moving to another runner</b> · ${reason}`, "g")),
      ).toHaveLength(2);
      expect(html).not.toContain("Drained");
      expect(html).not.toContain("Moving 2 sessions");
      expect(html).not.toContain("data-runner-move-all");
    });

    test("only admins see Move running work, and only while draining", () => {
      expect(
        slotsOf(runnerDetailMarkup(draining(two), { ...view, userId: "someone", role: "admin" })),
      ).toContain("Move running work</button>");
      const html = slotsOf(
        runnerDetailMarkup(draining(two), { ...view, userId: "someone", role: "member" }),
      );
      expect(html).toContain("2 sessions still run here.");
      expect(html).not.toContain("<button");
      const active = { ...draining(two), status: "active" as const };
      expect(runnerDetailMarkup(active, view)).not.toContain("Move running work");
      expect(runnerDetailMarkup(active, view)).not.toContain("runner-drain");
      // Busy with another change: shown, but not usable.
      expect(runnerDetailMarkup(draining(two), { ...view, busy: true })).toContain(
        'data-focus="move-all:01JRUNNER0000000000000000A" disabled>Move running work</button>',
      );
    });
  });

  test("the runner card lists every session to admins and members alike", () => {
    const busy = {
      ...runner,
      idle: false,
      slots: { used: 2, total: 3 },
      running: [working, closeout],
    };
    for (const role of ["admin", "member"]) {
      const html = runnerDetailMarkup(busy, { ...view, userId: "someone", role });
      const slots = /<section class="[^"]*" aria-labelledby="[^"]+-slots">.*?<\/section>/.exec(
        html,
      )?.[0];
      expect(slots?.match(/data-running-run=/g)).toHaveLength(2);
      expect(slots).toContain('<span class="lin-id">ENG-7</span>');
      expect(slots).toContain('href="/issues/ENG-7"><span class="lin-id">ENG-7</span>');
      expect(slots).toContain("<span>Working</span>");
      expect(slots).toContain(">12m</span>");
      expect(slots).toContain('<span class="lin-id">ENG-9</span>');
      expect(slots).toContain("<span>Closeout</span>");
      expect(slots).toContain(">1h 15m</span>");
      expect(slots).not.toContain("<button");
    }
    const idle = runnerDetailMarkup(
      { ...runner, slots: { used: 0, total: 1 }, running: [] },
      { ...view, userId: "someone", role: "member" },
    );
    expect(idle).toContain("Nothing running");
    expect(idle).not.toContain("data-running-run=");
  });

  test("free slots collapse into one row after the busy ones", () => {
    const some = runnerRunningMarkup([working], now, { used: 1, total: 3 });
    expect(some.match(/<li /g)).toHaveLength(2);
    expect(some).toContain('<span data-issue-glyph="running"></span>');
    expect(some).toContain(">2 slots free</span>");
    expect(runnerRunningMarkup([], now, { used: 0, total: 1 })).toContain(
      ">Nothing running · 1 slot free</span>",
    );
    const full = runnerRunningMarkup([working, closeout], now, { used: 2, total: 2 });
    expect(full.match(/data-issue-glyph=/g)).toHaveLength(2);
    expect(full).not.toContain("free");
    const prepare = runnerRunningMarkup([working], now, { used: 3, total: 4 });
    expect(prepare).toContain(">2 more slots busy</span>");
    expect(prepare).toContain(">1 slot free</span>");
    expect(runnerRunningMarkup([], now, { used: 1, total: 1 })).toContain(">1 slot busy</span>");
  });

  test("a runner with 2 live commands and 2 holds shows them separately", () => {
    const live = [
      { ...working, movable: true },
      { ...closeout, movable: true },
    ];
    const held = [
      { ...working, runId: "run-3", identifier: "ENG-11", movable: false },
      { ...working, runId: "run-4", identifier: "ENG-12", movable: false },
    ];
    const slots = { used: 4, total: 2 };
    expect(runnerSlotsLabel([...live, ...held], slots)).toBe(
      "2 running · 2 waiting for this runner · 2 slots",
    );
    expect(runnerSlotsLabel(live, { used: 2, total: 2 })).toBe("2 of 2 slots in use");
    const html = runnerRunningMarkup([...held, ...live], now, slots);
    expect(html.match(/data-running-run=/g)).toHaveLength(2);
    expect(html.match(/data-waiting-run=/g)).toHaveLength(2);
    expect(html.match(/Waiting for this runner/g)).toHaveLength(2);
    expect(html).toContain(`href="${routeHref({ view: "issues", id: "ENG-11" })}"`);
    expect(html).not.toContain('data-running-run="run-3"');
  });
});

test("runner routes carry the selected runner", () => {
  expect(parseRoute("/runners")).toEqual({ view: "runners", id: null });
  expect(parseRoute("/runners/runner-1")).toEqual({ view: "runners", id: "runner-1" });
  expect(routeHref({ view: "runners", id: "runner-1" })).toBe("/runners/runner-1");
  expect(routeHref({ view: "runners", id: null })).toBe("/runners");
});

describe("runner details", () => {
  test("an idle runner shows its host metrics, agents and controls", () => {
    const html = runnerDetailMarkup(runner, view);
    expect(html).toContain("build-box");
    expect(statusLine(html)).toBe('<span class="runner-state ok">Idle</span>');
    expect(html).not.toContain("Busy");
    expect(html).toContain(
      "<span>Runner 1.2.0</span><span>ubuntu 24.04</span><span>Seen 5 s ago</span>",
    );
    expect(html).not.toContain("Update available");
    expect(html).toContain(">42%<");
    expect(html).toContain("12 GB of 16 GB");
    expect(html).toContain(">0.50<");
    expect(html).toContain("5 min 0.25 · 15 min 0.13");
    expect(html).toContain("40 GB free of 100 GB");
    expect(runnerDetailMarkup({ ...runner, slots: { used: 2, total: 10 } }, view)).toContain(
      `<h3 id="runner-${runner.id}-slots">Running issues</h3><span class="gauge-value">2 of 10 slots in use</span>`,
    );
    expect(
      runnerRowMarkup({ ...runner, slots: { used: 2, total: 10 } }, { now, serverVersion: null }),
    ).toContain('title="2 of 10 slots in use"');
    expect(html).toContain('<span class="runner-state ok">Up to date</span>');
    expect(html).not.toContain("Signed in");
    expect(html).not.toContain("data-runner-sharing");
    expect(html).not.toContain("Share this runner");
    expect(html).toContain(">Pause<");
    expect(html).toContain(">Drain<");
    expect(html).toContain("Revoke access");
    expect(html).not.toContain(" disabled");
    expect(html).not.toContain("View health");
    expect(html).not.toContain("Check sign-in");
    expect(html).not.toContain("Check connection");
  });

  test("stray processes are listed with their age and CPU, busiest flagged", () => {
    expect(runnerDetailMarkup(runner, view)).not.toContain("Stray processes");
    const html = runnerDetailMarkup(
      {
        ...runner,
        metrics: {
          ...runner.metrics!,
          strayProcesses: [
            { pid: 4242, name: "bun", ageSeconds: 5 * 3600, cpuPercent: 160.4 },
            { pid: 77, name: "<bg>", ageSeconds: 90, cpuPercent: 0 },
          ],
        },
      },
      view,
    );
    expect(html).toContain(`<h3 id="runner-${runner.id}-strays">Stray processes</h3>`);
    expect(html).toContain('data-stray-pid="4242"');
    expect(html).toContain(
      '<span class="gauge-value high">160% CPU<span class="sr-only">, high</span>',
    );
    expect(html).toContain('data-stray-pid="77"');
    expect(html).toContain("&lt;bg&gt;");
    expect(html).toContain('<span class="gauge-value">0% CPU</span>');
    expect(html).toContain("PID 4242");
  });

  test("a busy runner says so", () => {
    const html = runnerDetailMarkup({ ...runner, idle: false }, view);
    expect(html).toContain('<span class="runner-state running">Busy</span>');
    expect(html).not.toContain(">Idle<");
  });

  test("an offline runner says when it was last seen and hides idle or busy", () => {
    const html = runnerDetailMarkup(
      { ...runner, idle: false, metrics: { ...runner.metrics!, reportedAt: now - 5 * 60_000 } },
      view,
    );
    expect(statusLine(html)).toBe('<span class="runner-state bad">Offline</span>');
    expect(html).toContain("<span>Seen 5 min ago</span>");
    expect(html).not.toContain("Busy");
    expect(html).not.toContain("Idle");
  });

  test("an unhealthy runner names its failed health check", () => {
    const html = runnerDetailMarkup(
      {
        ...runner,
        unhealthy: "EACCES: permission denied, lstat '/var/lib/paws-agent/.local/share'",
      },
      view,
    );
    expect(statusLine(html)).toBe(
      `<span class="runner-state bad">Unhealthy</span><span>Health check failed: ${esc("EACCES: permission denied, lstat '/var/lib/paws-agent/.local/share'")}</span>`,
    );
  });

  test("a runner that never reported is offline", () => {
    const html = runnerDetailMarkup({ ...runner, metrics: null, os: null, version: null }, view);
    expect(statusLine(html)).toBe('<span class="runner-state bad">Offline</span>');
    expect(html).toContain(
      "<span>Version not reported</span><span>OS not reported</span><span>Never seen</span>",
    );
    expect(html).toContain("This runner has not reported runner metrics yet.");
    expect(html).not.toContain("<progress");
    expect(html).not.toContain("Updated");
  });

  test("the runner says who its agents run as, read-only", () => {
    expect(runnerDetailMarkup({ ...runner, agentUser: "paws-agent" }, view)).toContain(
      "<span>Agents run as: paws-agent</span>",
    );
    expect(runnerDetailMarkup({ ...runner, agentUser: "runner" }, view)).toContain(
      "<span>Agents run as: paws-runner</span>",
    );
    expect(runnerDetailMarkup({ ...runner, agentUser: null }, view)).not.toContain("Agents run as");
  });

  test("an older runner version is flagged", () => {
    const html = runnerDetailMarkup({ ...runner, version: "1.1.9" }, view);
    expect(html).toContain("Update available");
  });

  test("members who do not own the host see no sharing control or owner controls", () => {
    const html = runnerDetailMarkup(runner, { ...view, userId: "someone", role: "member" });
    expect(html).not.toContain("data-runner-sharing");
    expect(html).not.toContain("The runner owner controls its sharing settings.");
    expect(html).not.toContain(">Pause<");
  });

  test("a revoked runner has no settings or controls", () => {
    const html = runnerDetailMarkup({ ...runner, status: "revoked" }, view);
    expect(statusLine(html)).toBe('<span class="runner-state bad">Revoked</span>');
    expect(html).not.toContain("data-runner-sharing");
    expect(html).not.toContain("data-runner-status");
    expect(html).not.toContain("data-runner-signin");
  });

  test("the runner card has no agent sign-in controls, even for its owner", () => {
    for (const role of ["admin", "member"]) {
      const html = runnerDetailMarkup(runner, { ...view, role });
      expect(html).not.toContain("data-runner-signin");
      expect(html).not.toContain(">Sign in</button>");
    }
  });

  describe("repositories", () => {
    test("everyone sees All repositories by default, with no host line", () => {
      const html = runnerDetailMarkup(
        { ...runner, repositories: { admin: null, host: null } },
        { ...view, userId: "member", role: "member" },
      );
      expect(html).toContain("<h3>Repositories</h3><div><p>Repositories: All repositories</p>");
      expect(html).not.toContain("Host config limits it to");
      expect(html).not.toContain("data-runner-repositories");
    });

    test("an admin list and the host limit both appear", () => {
      const html = runnerDetailMarkup(
        { ...runner, repositories: { admin: ["acme/paws"], host: ["acme/paws", "acme/looky"] } },
        { ...view, userId: "member", role: "member" },
      );
      expect(html).toContain("<p>Repositories: acme/paws</p>");
      expect(html).toContain(
        '<p class="muted">Host config limits it to: acme/paws, acme/looky</p>',
      );
    });

    test("admins choose All repositories or the workspace's repositories", () => {
      const listed: Runner = { ...runner, repositories: { admin: ["acme/old"], host: null } };
      const html = runnerDetailMarkup(listed, {
        ...view,
        workspaceRepositories: ["acme/paws", "ACME/old"],
      });
      expect(html).toContain(`data-runner-repositories="${runner.id}"`);
      expect(html).toMatch(/name="all"(?![^>]* checked)[^>]*><span>All repositories/);
      expect(html).toMatch(/value="ACME\/old"[^>]* checked/);
      expect(html).toMatch(/value="acme\/paws"(?![^>]* checked)/);
      expect(html.match(/name="repository"/g)).toHaveLength(2);
      const all = runnerDetailMarkup(listed, {
        ...view,
        workspaceRepositories: ["acme/paws"],
        repositoryDraft: null,
      });
      expect(all).toMatch(/name="all"[^>]* checked/);
      expect(all).toMatch(/value="acme\/paws"[^>]* disabled/);
      expect(runnerDetailMarkup({ ...listed, status: "revoked" }, view)).not.toContain(
        "<h3>Repositories</h3>",
      );
    });
  });

  describe("concurrency", () => {
    const tuned: Runner = {
      ...runner,
      slots: { used: 1, total: 2 },
      concurrency: { desired: 2, applied: 2, ceiling: 4 },
    };

    test("admins edit it next to the slots, up to the host limit", () => {
      const html = runnerDetailMarkup(tuned, view);
      expect(html).toContain('<h3>Slots</h3><div><form class="row" data-runner-concurrency=');
      expect(html).toContain(`data-runner-concurrency="${runner.id}"`);
      expect(html).toContain('aria-label="Slots, from 1 to 4" value="2"');
      expect(html).toContain("Runner limit 4. Runner applied 2.");
      expect(runnerDetailMarkup(tuned, { ...view, busy: true })).toMatch(
        /name="concurrency"[^>]* disabled/,
      );
      expect(runnerDetailMarkup(tuned, { ...view, concurrencyDraft: "3" })).toContain('value="3"');
    });

    test("members see the value without a field", () => {
      const html = runnerDetailMarkup(tuned, { ...view, userId: "member", role: "member" });
      expect(html).toContain(
        '<h3>Slots</h3><div>2 <span class="muted">Runner limit 4. Runner applied 2.</span></div>',
      );
      expect(html).not.toContain("data-runner-concurrency");
    });

    test("issue VMs show one fixed slot even before reporting capacity", () => {
      for (const concurrency of [null, tuned.concurrency]) {
        const html = runnerDetailMarkup({ ...tuned, isolation: "issue_vm", concurrency }, view);
        expect(html).toContain("<h3>Slots</h3><div>1 slot · issue VM</div>");
        expect(html).not.toContain("data-runner-concurrency");
        expect(html).not.toContain("Runner limit");
      }
    });

    test("a runner without a reported ceiling keeps its config value", () => {
      const html = runnerDetailMarkup(
        { ...tuned, concurrency: { desired: null, applied: 2, ceiling: null } },
        view,
      );
      expect(html).toContain("Update the runner to change it here.");
      expect(html).not.toContain("data-runner-concurrency");
      expect(runnerDetailMarkup({ ...tuned, status: "revoked" }, view)).not.toContain(
        "<h3>Slots</h3>",
      );
    });
  });
});

describe("live host metrics", () => {
  const metrics = { ...runner.metrics!, cpuCount: 4 };
  const card = (patch: Partial<NonNullable<Runner["metrics"]>>, extra: Partial<Runner> = {}) =>
    runnerDetailMarkup({ ...runner, ...extra, metrics: { ...metrics, ...patch } }, view);

  test("CPU, memory, disk and load show as bars at normal values", () => {
    const html = card({});
    expect(gauge(html, "cpu")).toContain('data-level="normal"');
    expect(gauge(html, "cpu")).toContain('<span class="gauge-value">42%</span>');
    expect(gauge(html, "cpu")).toContain('max="100" value="42"');
    expect(gauge(html, "memory")).toContain('<span class="gauge-value">75%</span>');
    expect(gauge(html, "memory")).toContain('max="100" value="75"');
    expect(gauge(html, "memory")).toContain("12 GB of 16 GB");
    expect(gauge(html, "disk")).toContain('<span class="gauge-value">60%</span>');
    expect(gauge(html, "disk")).toContain("40 GB free of 100 GB");
    expect(gauge(html, "load")).toContain('<span class="gauge-value">0.50</span>');
    expect(gauge(html, "load")).toContain('max="100" value="13"');
    expect(gauge(html, "load")).toContain("4 cores");
    expect(html).not.toContain('data-level="high"');
    expect(html).not.toContain(", high");
  });

  test("each metric turns orange above its limit", () => {
    const high = card({
      cpuPercent: 95,
      memoryAvailableBytes: 1 * 1024 ** 3,
      diskFreeBytes: 5 * 1024 ** 3,
      load1: 4.5,
    });
    for (const name of ["cpu", "memory", "disk", "load"]) {
      expect(gauge(high, name)).toContain('data-level="high"');
      expect(gauge(high, name)).toContain('class="gauge-value high"');
      expect(gauge(high, name)).toContain('<span class="sr-only">, high</span>');
    }
    expect(gauge(high, "load")).toContain('max="100" value="100"');
    const limits = card({
      cpuPercent: 90,
      memoryAvailableBytes: 1.6 * 1024 ** 3,
      diskFreeBytes: 10 * 1024 ** 3,
      load1: 4,
    });
    expect(limits).not.toContain('data-level="high"');
  });

  test("the slot count turns orange when all slots are in use", () => {
    const some = runnerDetailMarkup({ ...runner, slots: { used: 1, total: 3 } }, view);
    expect(some).toContain('<span class="gauge-value">1 of 3 slots in use</span>');
    const full = runnerDetailMarkup({ ...runner, slots: { used: 3, total: 3 } }, view);
    expect(full).toContain('<span class="gauge-value high">3 of 3 slots in use</span>');
  });

  test("metrics older than two heartbeats look stale", () => {
    const fresh = card({ reportedAt: now - 30_000 });
    expect(fresh).toContain("<span>Seen 30 s ago</span>");
    expect(fresh).not.toContain("Stale");
    expect(fresh).toContain('<dl class="runner-gauges">');
    const stale = card({ reportedAt: now - 31_000 });
    expect(statusLine(stale)).toBe('<span class="runner-state ok">Idle</span><span>Stale</span>');
    expect(stale).toContain('<dl class="runner-gauges stale">');
    expect(stale).toContain('aria-label="Runner metrics" data-stale=""');
  });

  test("a runner without metrics says so instead of drawing empty bars", () => {
    const html = runnerDetailMarkup({ ...runner, metrics: null }, view);
    expect(html).toContain("This runner has not reported runner metrics yet.");
    expect(html).not.toContain("runner-gauges");
    const partial = card({ cpuPercent: null, diskTotalBytes: null });
    expect(gauge(partial, "cpu")).toContain("Not reported");
    expect(gauge(partial, "cpu")).not.toContain("<progress");
    expect(gauge(partial, "disk")).toContain("Not reported");
  });

  test("a runner without cpuCount shows load as a number", () => {
    for (const cpuCount of [undefined, null]) {
      const html = card({ cpuCount });
      expect(gauge(html, "load")).toContain('<span class="gauge-value">0.50</span>');
      expect(gauge(html, "load")).toContain("5 min 0.25 · 15 min 0.13");
      expect(gauge(html, "load")).not.toContain("<progress");
      expect(gauge(html, "load")).toContain('data-level="normal"');
    }
    expect(gauge(card({ cpuCount: null, load1: 40 }), "load")).toContain('data-level="normal"');
  });
});

describe("simpler runner card", () => {
  test("one status line replaces the separate tags", () => {
    const html = runnerDetailMarkup(
      { ...runner, status: "draining", idle: false, version: "1.1.0" },
      view,
    );
    expect(statusLine(html)).toBe(
      '<span class="runner-state running">Busy</span><span>Draining</span><span>Update available</span>',
    );
    expect(html.match(/class="runner-state /g)?.length).toBe(
      1 + (runner.codingAgents?.length ?? 0),
    );
  });

  test("the runner id sits behind a copy action instead of a chip", () => {
    const html = runnerDetailMarkup(runner, view);
    expect(html).toContain(
      `<button class="btn" data-variant="ghost" data-runner-copy="${runner.id}" data-focus="copy:${runner.id}" title="${runner.id}" aria-label="Copy runner ID ${runner.id}">Copy ID</button>`,
    );
    expect(html).not.toContain(`<code>${runner.id}</code>`);
  });

  test("the Agents block lists each coding agent with its installed version and install status", () => {
    const html = runnerDetailMarkup(
      {
        ...runner,
        codingAgents: [
          { agent: "claude", current: "2.0.0", pending: null, reportedAt: now },
          {
            agent: "codex",
            current: "0.9.0",
            pending: {
              version: "1.0.0",
              status: "installing",
              sessions: null,
              error: null,
              requestedAt: now,
            },
            reportedAt: now,
          },
        ],
      },
      view,
    );
    const block = /id="runner-[^"]+-agents">Agents<\/h3>.*?<\/section>/.exec(html)?.[0] ?? "";
    expect(block).toContain('<li class="runner-skill" data-coding-agent="claude">');
    expect(block).toContain('<b>Claude</b><span class="mono">2.0.0</span>');
    expect(block).toContain('<b>Codex</b><span class="mono">0.9.0</span>');
    expect(block).toContain('<span class="runner-state running">Installing</span>');
    expect(block).toContain(
      '<a href="/settings/agent-accounts" data-runner-accounts>Your agent accounts</a>',
    );
    const other = runnerDetailMarkup(
      { ...runner, ownerName: "Ada Lovelace" },
      { ...view, userId: "someone", role: "admin" },
    );
    expect(other).toContain("Uses Ada Lovelace’s agent accounts");
    expect(other).not.toContain("data-runner-accounts");
    for (const text of ["Sign-in<", "Usage<", "Extra usage", "Sign in first", "<table"])
      expect(block).not.toContain(text);
    expect(html).not.toContain("data-runner-extra-usage");
  });

  test("a runner that reports no coding agents says so and still links to Agent accounts", () => {
    const { codingAgents: _, ...older } = runner;
    const html = runnerDetailMarkup(older, view);
    expect(html).toContain("This runner does not report its coding agents.");
    expect(html).toContain('href="/settings/agent-accounts"');
  });

  test("heartbeats in a second render update the values in place", () => {
    const first = runnerDetailMarkup(runner, view);
    const next = runnerDetailMarkup(
      { ...runner, metrics: { ...runner.metrics!, cpuPercent: 97, reportedAt: now + 10_000 } },
      { ...view, now: now + 12_000 },
    );
    expect(first).toContain('max="100" value="42"');
    expect(next).toContain('max="100" value="97"');
    expect(next).toContain("<span>Seen 2 s ago</span>");
    const gauges = (html: string) => [...html.matchAll(/data-gauge="([a-z]+)"/g)].map((m) => m[1]);
    expect(gauges(next)).toEqual(["cpu", "memory", "disk", "load"]);
    expect(gauges(next)).toEqual(gauges(first));
  });
});

test("updated labels count seconds, then minutes and hours", () => {
  expect(updatedLabel(now - 5_000, now)).toBe("5 s ago");
  expect(updatedLabel(now + 2_000, now)).toBe("0 s ago");
  expect(updatedLabel(now - 3 * 60_000, now)).toBe("3 min ago");
  expect(updatedLabel(now - 2 * 3_600_000, now)).toBe("2 h ago");
});

test("pause leads the controls in the page header and resumes a paused runner", () => {
  const html = runnerDetailMarkup({ ...runner, status: "paused" }, view);
  expect(html).toMatch(
    /<div class="row runner-actions"><button class="btn" data-runner-status="active"[^>]*>Resume<\/button>/,
  );
  expect(html).not.toContain(">Pause<");
});

test("drain comes before revoke, and both wait while a change is saved", () => {
  const html = runnerActionsMarkup(
    { id: "runner-1", status: "paused" },
    { manages: true, busy: false },
  );
  expect(html.indexOf("Drain")).toBeLessThan(html.indexOf("Revoke access"));
  expect(
    runnerActionsMarkup({ id: "runner-1", status: "active" }, { manages: true, busy: true }).match(
      / disabled/g,
    ),
  ).toHaveLength(2);
});

test("versions compare numerically", () => {
  expect(compareVersions("1.9.0", "1.10.0")).toBe(-1);
  expect(compareVersions("v2.0", "2.0.0")).toBe(0);
  expect(compareVersions("2.1.0", "2.0.5")).toBe(1);
  expect(compareVersions("dev", "1.0.0")).toBeNull();
});

describe("coding agent versions", () => {
  test("shows the offered version and why a version was refused", () => {
    const at = Date.parse("2026-10-24T12:00:00Z");
    const html = agentCatalogMarkup(
      [
        {
          agent: "claude",
          offered: "0.88.0",
          refused: [
            {
              version: "0.89.0",
              reason:
                "The integrity of @agentclientprotocol/claude-agent-acp@0.89.0 changed <after>.",
            },
          ],
          checkedAt: at - 2 * 60 * 60 * 1000,
        },
        { agent: "grok", offered: null, refused: [], checkedAt: at },
      ],
      [],
      at,
      { manages: false, busy: false, behind: 0 },
    );
    expect(html).toContain("Coding agent versions");
    expect(html).toContain('<span class="mono">0.88.0</span>');
    expect(html).toContain('Refused <span class="mono">0.89.0</span>');
    expect(html).toContain("claude-agent-acp@0.89.0 changed &lt;after&gt;.");
    expect(html).toContain("Checked 2 h ago");
    expect(html).toContain("No version is eligible yet");
  });
});

describe("hostEnrollmentCommand", () => {
  const enrollment = {
    token: "tok_en-123",
    expiresAt: now,
    name: "Pascal's box",
    config: {
      controlPlaneUrl: "https://paws.example.com",
      runnerApiUrl: "https://paws.example.com:8788",
    },
  };
  const command = hostEnrollmentCommand(enrollment, true);
  const steps = command.split(" && \\\n  ");
  const conffileOptions = "-o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold";
  test("grants or denies Docker for agent jobs explicitly, so the installer never asks a terminal", () => {
    expect(steps).toContain(
      `sudo env DEBIAN_FRONTEND=noninteractive PAWS_RUNNER_DOCKER_ACCESS=grant apt-get install -y ${conffileOptions} --reinstall "./$deb"`,
    );
    expect(hostEnrollmentCommand(enrollment, false)).toContain(
      `PAWS_RUNNER_DOCKER_ACCESS=deny apt-get install -y ${conffileOptions} --reinstall "./$deb"`,
    );
    expect(hostEnrollmentCommand(enrollment, false)).not.toContain("rootlesskit");
  });
  test("configures pending packages after updating and passes conffile options to both installs", () => {
    const updateIndex = steps.indexOf("sudo apt-get update");
    const configure =
      "{ sudo env DEBIAN_FRONTEND=noninteractive dpkg --force-confdef --force-confold --configure -a || true; }";
    expect(updateIndex).toBeGreaterThanOrEqual(0);
    expect(steps[updateIndex + 1]).toBe(configure);
    const installs = steps.filter((step) => step.includes("apt-get install"));
    expect(installs).toHaveLength(2);
    for (const install of installs) {
      expect(install).toContain(conffileOptions);
      expect(steps.indexOf(install)).toBeGreaterThan(updateIndex + 1);
    }
    expect(hostEnrollmentCommand(enrollment, false).split(" && \\\n  ")[updateIndex + 1]).toBe(
      configure,
    );
  });
  test("installs the .deb the release workflow attaches and the docs name, checked against its .sha256", async () => {
    const root = new URL("../../../../", import.meta.url);
    const workflow = await Bun.file(new URL(".github/workflows/runner-release.yml", root)).text();
    const docs = await Bun.file(new URL("docs/runner-enrollment.md", root)).text();
    expect(workflow).toContain('gh release upload "$RELEASE_TAG" dist/*.deb dist/*.sha256');
    expect(workflow).toContain("deb-package.py");
    expect(RUNNER_RELEASES).toBe(
      `https://github.com/${/--repo (\S+)/.exec(workflow)?.[1]}/releases`,
    );
    expect(docs).toContain(`${RUNNER_RELEASES}/latest`);
    expect(steps[0]).toContain(`${RUNNER_RELEASES}/latest`);
    expect(steps[1]).toBe('deb="paws-runner_${tag##*/v}_$(dpkg --print-architecture).deb"');
    expect(steps[3]).toContain(`${RUNNER_RELEASES}/download/\${tag##*/}/$deb.sha256`);
    expect(steps[4]).toBe('sha256sum --check "$deb.sha256"');
    expect(command).not.toContain("get.paws.boo");
  });
  test("keeps every other key of an existing config.json and updates only the URLs", async () => {
    const dir = await mkdtemp(join(tmpdir(), "paws-runner-config-"));
    const path = join(dir, "config.json");
    await writeFile(
      path,
      JSON.stringify({
        controlPlaneUrl: "https://old.example.com",
        runnerApiUrl: "https://old.example.com:8788",
        allowedRepositories: ["acme/app"],
        concurrency: 3,
        agentUser: "runner",
      }),
    );
    const step = steps
      .find((each) => each.includes("then sudo python3"))!
      .replaceAll("/etc/paws-runner/config.json", path)
      .replaceAll("sudo ", "");
    const run = Bun.spawnSync(["sh", "-c", step]);
    expect(run.exitCode).toBe(0);
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({
      controlPlaneUrl: "https://paws.example.com",
      runnerApiUrl: "https://paws.example.com:8788",
      allowedRepositories: ["acme/app"],
      concurrency: 3,
      agentUser: "runner",
    });
    await rm(dir, { recursive: true });
  });
  test("installs, configures, enrolls with a token file and starts the daemon", () => {
    expect(command).toContain(
      "--name 'Pascal'\\''s box' --token-file /etc/paws-runner/enrollment-token",
    );
    expect(command).toContain('"runnerApiUrl":"https://paws.example.com:8788"');
    expect(command).not.toContain("allowedRepositories");
    expect(command).not.toContain("concurrency");
    expect(command.endsWith("sudo systemctl enable --now paws-runner.service")).toBe(true);
  });
  test("passes the token only through the printf builtin into a root-owned 0600 file", () => {
    const carrying = steps.filter((step) => step.includes("tok_en-123"));
    expect(carrying).toEqual([
      "printf '%s\\n' 'tok_en-123' | sudo install -o root -g root -m 0600 /dev/stdin /etc/paws-runner/enrollment-token",
    ]);
  });
});

test("Create VM names the size it asks exe.dev for", () => {
  expect(memberVmSizeMarkup(undefined)).toBe("");
  expect(memberVmSizeMarkup({})).toContain(
    "Create VM uses exe.dev&#39;s default size, in the exe.dev team&#39;s default placement.",
  );
  expect(
    memberVmSizeMarkup({ cpu: 8, memoryGb: 16, diskGb: 100, image: "ubuntu:24.04" }),
  ).toContain("Create VM uses 8 CPUs · 16 GB memory · 100 GB disk · image ubuntu:24.04, in");
  expect(memberVmSizeMarkup({ cpu: 1 })).toContain(
    "Create VM uses 1 CPU · default memory · default disk, in the exe.dev team&#39;s default placement.",
  );
  expect(memberVmSizeMarkup({ pool: "build" })).toContain(
    'Create VM uses exe.dev&#39;s default size, in exe.dev pool <b class="mono">build</b>.',
  );
});

test("Create VM offers the other exe.dev pools for one VM", () => {
  const pools = {
    state: "listed" as const,
    pools: [
      { name: "build", region: "lon", status: "active" },
      { name: "gpu", region: "nyc", status: "pending" },
    ],
  };
  const html = memberVmPoolMarkup("build", pools, { choice: "", busy: false });
  expect(html).toContain('<option value="" selected>build ([member_vm] pool)</option>');
  expect(html).toContain('<option value="gpu">gpu · nyc · pending</option>');
  expect(html).not.toContain('value="build"');
  expect(memberVmPoolMarkup(undefined, pools, { choice: "gpu", busy: false })).toContain(
    '<option value="">Team default placement</option>',
  );
  expect(
    memberVmPoolMarkup(
      "build",
      { state: "listed", pools: [pools.pools[0]!] },
      { choice: "", busy: false },
    ),
  ).toBe("");
  expect(
    memberVmPoolMarkup(
      undefined,
      { state: "failed", error: "exe.dev refused the token." },
      { choice: "", busy: false },
    ),
  ).toContain("exe.dev pools could not be listed: exe.dev refused the token.");
});

describe("member VM", () => {
  const vm = (patch: Partial<MemberVm> = {}): MemberVm => ({
    id: "vm",
    vmName: "ada-paws",
    step: "install",
    failure: null,
    runnerId: null,
    size: null,
    steps: [
      { step: "create", state: "done", elapsedMs: 12_000 },
      { step: "install", state: "running", elapsedMs: 95_000 },
      { step: "enroll", state: "pending", elapsedMs: null },
      { step: "health", state: "pending", elapsedMs: null },
    ],
    ...patch,
  });

  test("shows the four steps with their state and elapsed time", () => {
    const html = memberVmMarkup(vm(), { busy: false, runner: null, own: true });
    expect(html).toContain("ada-paws");
    expect(html.match(/data-vm-step=/g)).toHaveLength(4);
    expect(html).toContain('data-vm-step="create" data-vm-state="done"');
    expect(html).toContain('data-vm-step="install" data-vm-state="running"');
    expect(html).toContain("12s");
    expect(html).toContain("1m 35s");
    expect(html).toContain("Setting up");
    expect(html).not.toContain("data-vm-retry");
  });

  test("a failed step shows the stored error, escaped, and Retry", () => {
    const failed = vm({
      failure: "ada-paws: <install> failed",
      steps: vm().steps.map((entry) =>
        entry.step === "install" ? { ...entry, state: "failed" } : entry,
      ),
    });
    const html = memberVmMarkup(failed, { busy: false, runner: null, own: true });
    expect(html).toContain("ada-paws: &lt;install&gt; failed");
    expect(html).toContain("data-vm-retry");
    expect(memberVmMarkup(failed, { busy: true, runner: null, own: true })).toMatch(
      /data-vm-retry[^>]*disabled/,
    );
  });

  test("a Ready VM has no card, and a removed runner offers enrollment again by id", () => {
    const ready = vm({
      step: "ready",
      runnerId: runner.id,
      steps: vm().steps.map((entry) => ({ ...entry, state: "done", elapsedMs: 1000 })),
    });
    expect(memberVmMarkup(ready, { busy: false, runner, own: true })).toBe("");
    expect(
      memberVmMarkup(ready, { busy: false, runner: { ...runner, status: "paused" }, own: true }),
    ).toBe("");
    const removed = memberVmMarkup(ready, {
      busy: false,
      runner: { ...runner, status: "revoked" },
      own: true,
    });
    expect(removed).toContain('data-vm-retry="vm"');
    expect(removed).toContain("Enroll again");
    expect(removed).toContain("Removed");
    expect(memberVmMarkup(ready, { busy: false, runner: null, own: false })).toBe("");
  });

  const deleting = (patch: Partial<NonNullable<MemberVm["deleting"]>> = {}): MemberVm =>
    vm({
      step: "ready",
      runnerId: runner.id,
      deleting: {
        step: "destroy",
        failure: null,
        blocked: [],
        force: false,
        steps: [
          { step: "drain", state: "done", elapsedMs: 1000 },
          { step: "tailnet", state: "done", elapsedMs: 2000 },
          { step: "revoke", state: "done", elapsedMs: 500 },
          { step: "destroy", state: "running", elapsedMs: 4000 },
          { step: "clear", state: "pending", elapsedMs: null },
        ],
        ...patch,
      },
    });

  test("Delete VM sits on the VM and opens a confirmation that names it", () => {
    const html = memberVmMarkup(vm(), { busy: false, runner: null, own: true });
    expect(html).toContain('data-vm-delete="vm"');
    expect(html).toContain("Delete VM");
    expect(memberVmMarkup(vm(), { busy: true, runner: null, own: true })).toMatch(
      /data-vm-delete="vm"[^>]*disabled/,
    );
    const dialog = memberVmDeleteDialogMarkup(vm(), { busy: false });
    expect(dialog).toContain("<dialog");
    expect(dialog).toContain('Delete VM <span class="mono">ada-paws</span>?');
    expect(dialog).toContain("will be destroyed on exe.dev");
    expect(dialog).toContain("its runner removed from Paws");
    expect(dialog).toContain('data-vm-delete-confirm="vm"');
    expect(dialog).toContain("data-vm-delete-cancel");
  });

  test("a delete in progress shows its five steps instead of the setup", () => {
    const html = memberVmMarkup(deleting(), { busy: false, runner, own: true });
    expect(html.match(/data-vm-delete-step=/g)).toHaveLength(5);
    expect(html).toContain('data-vm-delete-step="revoke" data-vm-state="done"');
    expect(html).toContain('data-vm-delete-step="destroy" data-vm-state="running"');
    expect(html).toContain("Deleting");
    expect(html).not.toContain("data-vm-step=");
    expect(html).not.toContain("data-vm-delete=");
    expect(html).not.toContain("data-vm-delete-retry");
  });

  test("a failed delete step shows the error and Retry", () => {
    const failed = deleting({
      failure: "exe.dev deleteVm for ada-paws failed with HTTP 429 (rate_limited).",
      steps: deleting().deleting!.steps.map((entry) =>
        entry.step === "destroy" ? { ...entry, state: "failed" } : entry,
      ),
    });
    const html = memberVmMarkup(failed, { busy: false, runner, own: true });
    expect(html).toContain("rate_limited");
    expect(html).toContain("Delete failed");
    expect(html).toContain('data-vm-delete-retry="vm"');
    expect(html).not.toContain("data-vm-delete-force");
  });

  test("a running task blocks the delete by name and offers Force delete", () => {
    const blocked = deleting({
      step: "drain",
      failure: "PAS-901 is running on ada-paws.",
      blocked: [{ itemId: "item", identifier: "PAS-901", title: "Fix <login>" }],
      steps: deleting().deleting!.steps.map((entry, index) => ({
        ...entry,
        state: index === 0 ? "failed" : "pending",
        elapsedMs: index === 0 ? 10 : null,
      })),
    });
    const html = memberVmMarkup(blocked, { busy: false, runner, own: true });
    expect(html).toContain("PAS-901");
    expect(html).toContain("Fix &lt;login&gt;");
    expect(html).toContain("Blocked");
    expect(html).toContain('data-vm-delete-retry="vm"');
    expect(html).toContain('data-vm-delete-force="vm"');
    expect(html).toContain("the way Stop does");
    const forced = memberVmMarkup(
      { ...blocked, deleting: { ...blocked.deleting!, force: true } },
      { busy: false, runner, own: true },
    );
    expect(forced).not.toContain("data-vm-delete-force");
  });

  test("another member's VM is named for its owner and has no Retry", () => {
    const failed = vm({ id: "grace-vm", ownerName: "Grace Hopper", step: "create", failure: "x" });
    const html = memberVmMarkup(failed, { busy: false, runner: null, own: false });
    expect(html).toContain("Grace Hopper&#39;s VM");
    expect(html).not.toContain("data-vm-retry");
    expect(
      memberVmMarkup({ ...deleting(), ownerName: "Alan" }, { busy: false, runner, own: false }),
    ).toContain("Deleting Alan&#39;s VM");
  });

  test("a runner's page offers Delete VM for the VM behind it", () => {
    const html = runnerVmMarkup(vm({ step: "ready", runnerId: runner.id }), { busy: false });
    expect(html).toContain("exe.dev VM");
    expect(html).toContain('data-vm-delete="vm"');
    expect(runnerVmMarkup(deleting(), { busy: false })).toContain("data-vm-delete-step");
  });

  test("Move to pool offers the other pools with exe.dev's warning, or exe.dev's refusal", () => {
    const pools = {
      state: "listed" as const,
      pools: [
        { name: "build", region: null, status: null },
        { name: "gpu", region: null, status: null },
      ],
    };
    const html = runnerVmMarkup(vm({ step: "ready", pool: "build" }), {
      busy: false,
      pools,
      denied: null,
    });
    expect(html).toContain('It is in exe.dev pool <b class="mono">build</b>.');
    expect(html).toContain('data-vm-move="vm"');
    expect(html).toContain('<option value="gpu">gpu</option>');
    expect(html).not.toContain('<option value="build">');
    expect(html).toContain("can take several minutes and needs an exe.dev team admin token");
    const denied = memberVmMoveMarkup(vm(), pools, {
      busy: false,
      denied: "exe.dev refused moving ada-paws to pool gpu: only team admins can adopt VMs.",
    });
    expect(denied).not.toContain("data-vm-move=");
    expect(denied).toContain("only team admins can adopt VMs.");
    expect(memberVmMoveMarkup(vm(), { state: "loading" }, { busy: false, denied: null })).toBe("");
  });

  test("the runner row names its owner", () => {
    const html = runnerRowMarkup(
      { ...runner, ownerName: "Ada Lovelace" },
      { now, serverVersion: null },
    );
    expect(html).toContain("ubuntu 24.04 · Ada Lovelace · Claude");
  });
});

test("a new paused runner tells its member owner to sign in and turn it on", () => {
  const fresh = { ...runner, status: "paused" as const, hasRunWork: false };
  const html = runnerDetailMarkup(fresh, { ...view, role: "member" });
  expect(html).toContain(
    'Add <a href="/settings/agent-accounts" data-runner-accounts>your agent accounts</a>, then turn it on.',
  );
  const admin = runnerDetailMarkup(
    { ...fresh, ownerName: "Ada Lovelace" },
    { ...view, userId: "someone", role: "admin" },
  );
  expect(admin).toContain("Turn it on once Ada Lovelace has added agent accounts.");
  expect(admin).not.toContain("data-runner-accounts");
  expect(html).toContain('data-runner-status="active"');
  expect(html).toContain(">Turn on</button>");
  expect(html).not.toContain("data-runner-signin");
  const used = runnerDetailMarkup({ ...fresh, hasRunWork: true }, view);
  expect(used).toContain(">Resume</button>");
  expect(used).not.toContain("then turn it on.");
  const active = runnerDetailMarkup({ ...fresh, status: "active" }, view);
  expect(active).toContain(">Pause</button>");
  expect(active).not.toContain("then turn it on.");
});

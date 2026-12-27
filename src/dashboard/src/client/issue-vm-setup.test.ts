import { describe, expect, test } from "bun:test";
import { fullStatusFixture, pageData } from "../../test/fixtures";
import {
  parseIssueDetailResponse,
  type ItemState,
  type StatusIssueVm,
  type StatusIssueVmAttempt,
} from "../contract";
import {
  issueVmPageSlots,
  issueVmPageView,
  issueVmSetupSection,
  issueVmSetupView,
  setupDuration,
  type IssueVmSetupView,
} from "./issue-vm-setup";
import { render } from "./render";

const NOW = "2026-12-21T10:30:00.000Z";
const at = (minute: number, second = 0) =>
  `2026-12-21T10:${String(minute).padStart(2, "0")}:${String(second).padStart(2, "0")}.000Z`;

function attempt(change: Partial<StatusIssueVmAttempt> = {}): StatusIssueVmAttempt {
  return {
    attempt: 1,
    provider: "acme-vm",
    state: "creating",
    runner: null,
    host: null,
    requestedAt: at(0),
    createdAt: null,
    packagesAt: null,
    runnerInstallAt: null,
    runnerOnlineAt: null,
    reusedAt: null,
    endedAt: null,
    failure: null,
    ...change,
  };
}

function view(input: {
  state?: ItemState;
  issueVm?: StatusIssueVm;
  attempts?: StatusIssueVmAttempt[];
  runStartedAt?: string;
}): IssueVmSetupView | null {
  return issueVmSetupView({
    state: input.state ?? "queued",
    issueVm: input.issueVm,
    attempts: input.attempts ?? [],
    run: input.runStartedAt ? { startedAt: input.runStartedAt } : undefined,
    generatedAt: NOW,
  });
}

const steps = (setup: IssueVmSetupView | null, index = -1) =>
  setup!.attempts.at(index)!.steps.map((step) => [step.id, step.state, step.label] as const);

describe("issue VM setup view", () => {
  test("a non-VM issue has no setup view and renders nothing", () => {
    expect(view({})).toBeNull();
    expect(issueVmSetupSection(null, true)).toBe("");
  });

  test("an unavailable host shows the capacity wait and no VM, runner or agent yet", () => {
    const setup = view({
      issueVm: {
        provider: "unknown",
        state: "unknown",
        phase: "waiting",
        since: at(10),
        detail: "Waiting for an issue VM: Waiting for a VM host to come back online.",
      },
    });
    expect(setup).toMatchObject({ settingUp: true, failed: false, replacement: null });
    expect(steps(setup)).toEqual([
      ["waiting", "current", "Waiting for a VM host to come back online."],
      ["created", "upcoming", "VM created"],
      ["runner_online", "upcoming", "Runner online"],
      ["agent", "upcoming", "Agent started"],
    ]);
    expect(setup!.attempts[0]!.steps[0]!.ms).toBe(20 * 60_000);
    const html = issueVmSetupSection(setup, false);
    expect(html).toContain('data-issue-vm-setup="active"');
    expect(html).toContain("for 20m");
    expect(html).toContain("Not yet");
  });

  test("each setup step reads as its own row while the VM is built", () => {
    const vm = (phase: StatusIssueVm["phase"], since: string): StatusIssueVm => ({
      provider: "acme-vm",
      state: "creating",
      phase,
      since,
      detail: null,
    });
    expect(steps(view({ issueVm: vm("requested", at(0)), attempts: [attempt()] }))).toEqual([
      ["requested", "done", "VM requested"],
      ["created", "current", "Waiting for the provider to create the VM"],
      ["runner_online", "upcoming", "Runner online"],
      ["agent", "upcoming", "Agent started"],
    ]);
    const packages = view({
      issueVm: vm("packages", at(4)),
      attempts: [attempt({ createdAt: at(3), packagesAt: at(4) })],
    });
    expect(steps(packages)).toEqual([
      ["requested", "done", "VM requested"],
      ["created", "done", "VM created"],
      ["packages", "current", "Installing packages"],
      ["runner_online", "upcoming", "Runner online"],
      ["agent", "upcoming", "Agent started"],
    ]);
    expect(packages!.attempts[0]!.steps.map((step) => step.ms)).toEqual([
      3 * 60_000,
      60_000,
      26 * 60_000,
      null,
      null,
    ]);
    const connecting = view({
      issueVm: vm("connecting", at(6)),
      attempts: [attempt({ createdAt: at(3), packagesAt: at(4), runnerInstallAt: at(6) })],
    });
    expect(steps(connecting).slice(3)).toEqual([
      ["runner_install", "done", "Runner install started"],
      ["runner_online", "current", "Waiting for the runner to connect"],
      ["agent", "upcoming", "Agent started"],
    ]);
  });

  test("a VM whose runner is online waits for the scheduler without showing agent work", () => {
    const online = attempt({
      state: "awake",
      createdAt: at(3),
      runnerInstallAt: at(5),
      runnerOnlineAt: at(7),
      runner: "issue-vm-eng-101",
    });
    const setup = view({
      issueVm: {
        provider: "acme-vm",
        state: "awake",
        phase: "online",
        since: at(7),
        detail: "Its issue VM is online: waiting for its slot to free up.",
      },
      attempts: [online],
      // Invariant: A run that started before this runner came online is not this VM's agent.
      runStartedAt: at(1),
    });
    expect(setup!.settingUp).toBe(true);
    expect(steps(setup).slice(-2)).toEqual([
      ["runner_online", "done", "Runner online"],
      ["agent", "current", "Its issue VM is online: waiting for its slot to free up."],
    ]);
    expect(issueVmSetupSection(setup, false)).toContain("runner issue-vm-eng-101");
  });

  test("VM created, runner online and agent started are three separate steps", () => {
    const setup = view({
      state: "running",
      issueVm: { provider: "acme-vm", state: "awake", phase: "ready", since: at(8), detail: null },
      attempts: [
        attempt({
          state: "awake",
          createdAt: at(3),
          runnerInstallAt: at(5),
          runnerOnlineAt: at(7),
        }),
      ],
      runStartedAt: at(8),
    });
    expect(setup!.settingUp).toBe(false);
    expect(steps(setup)).toEqual([
      ["requested", "done", "VM requested"],
      ["created", "done", "VM created"],
      ["runner_install", "done", "Runner install started"],
      ["runner_online", "done", "Runner online"],
      ["agent", "done", "Agent started"],
    ]);
    expect(setup!.attempts[0]!.steps.map((step) => step.ms)).toEqual([
      3 * 60_000,
      2 * 60_000,
      2 * 60_000,
      60_000,
      null,
    ]);
    expect(issueVmSetupSection(setup, false)).toBe("");
    expect(issueVmSetupSection(setup, true)).toContain('data-issue-vm-setup="done"');
  });

  test("a provider timeout keeps its redacted failure and says Paws replaces it", () => {
    const setup = view({
      issueVm: {
        provider: "acme-vm",
        state: "failed",
        phase: "failed",
        since: at(10),
        detail: "Acme VMs did not create the VM within 10 minutes",
      },
      attempts: [
        attempt({
          state: "failed",
          endedAt: at(10),
          failure: "Acme VMs did not create the VM within 10 minutes",
        }),
      ],
    });
    expect(setup).toMatchObject({
      settingUp: true,
      failed: true,
      replacement: "Paws replaces the failed VM automatically.",
    });
    expect(setup!.attempts[0]).toMatchObject({ label: "Failed", tone: "needs_human" });
    expect(setup!.attempts[0]!.steps).toEqual([
      expect.objectContaining({ id: "requested", state: "done", ms: 10 * 60_000 }),
      expect.objectContaining({
        id: "created",
        state: "failed",
        label: "VM created: failed",
        at: at(10),
        detail: "Acme VMs did not create the VM within 10 minutes",
      }),
    ]);
    const html = issueVmSetupSection(setup, false);
    expect(html).toContain("Acme VMs did not create the VM within 10 minutes");
    expect(html).not.toContain("Agent started");
  });

  test("a failed VM on an ended item keeps the failure without promising a replacement", () => {
    const setup = view({
      state: "needs_human",
      attempts: [attempt({ state: "failed", endedAt: at(10), failure: "quota exceeded" })],
    });
    expect(setup).toMatchObject({ settingUp: false, failed: true, replacement: null });
    expect(issueVmSetupSection(setup, false)).toContain("quota exceeded");
  });

  test("a successful replacement keeps the failed attempt listed above the new one", () => {
    const setup = view({
      state: "running",
      issueVm: { provider: "harbor", state: "awake", phase: "ready", since: at(25), detail: null },
      attempts: [
        attempt({
          provider: "harbor",
          state: "failed",
          createdAt: at(2),
          runnerInstallAt: at(4),
          endedAt: at(6),
          failure: "The runner never connected",
        }),
        attempt({
          attempt: 2,
          provider: "harbor",
          state: "awake",
          requestedAt: at(12),
          createdAt: at(15),
          runnerInstallAt: at(18),
          runnerOnlineAt: at(22),
          runner: "vm-runner-2",
        }),
      ],
      runStartedAt: at(25),
    });
    expect(setup).toMatchObject({
      settingUp: false,
      failed: true,
      replacement: "Paws replaced the failed VM automatically with attempt 2.",
    });
    expect(steps(setup, 0)).toEqual([
      ["requested", "done", "VM requested"],
      ["created", "done", "VM created"],
      ["runner_install", "done", "Runner install started"],
      ["runner_online", "failed", "Runner online: failed"],
    ]);
    expect(steps(setup, 1).at(-1)).toEqual(["agent", "done", "Agent started"]);
    const html = issueVmSetupSection(setup, false);
    expect(html.indexOf('data-vm-attempt="1"')).toBeLessThan(html.indexOf('data-vm-attempt="2"'));
    expect(html).toContain("VM attempt 1");
    expect(html).toContain("The runner never connected");
  });

  test("a replacement still waiting for capacity keeps the failed attempt", () => {
    const setup = view({
      issueVm: {
        provider: "unknown",
        state: "unknown",
        phase: "waiting",
        since: at(12),
        detail: "Waiting for an issue VM: Waiting for a free slot on a VM host.",
      },
      attempts: [
        attempt({ provider: "host", state: "failed", endedAt: at(8), failure: "host gone" }),
      ],
    });
    expect(setup!.attempts.map((entry) => [entry.attempt, entry.label])).toEqual([
      [1, "Failed"],
      [2, "Waiting"],
    ]);
    expect(setup!.replacement).toBe(
      "Paws is replacing the failed VM: attempt 2 is waiting for capacity.",
    );
  });

  test("a reused VM shows the reuse and wake instead of creation steps", () => {
    const reused = attempt({
      state: "asleep",
      requestedAt: at(0),
      createdAt: at(1),
      runnerOnlineAt: at(2),
      reusedAt: at(20),
      runner: "warm-vm",
    });
    const waking = view({
      issueVm: {
        provider: "acme-vm",
        state: "asleep",
        phase: "waking",
        since: at(21),
        detail: "Reused issue VM",
      },
      attempts: [reused],
    });
    expect(steps(waking)).toEqual([
      ["reused", "done", "Reused a VM from an earlier issue"],
      ["waking", "current", "Waking the VM"],
      ["runner_online", "upcoming", "Runner online"],
      ["agent", "upcoming", "Agent started"],
    ]);
    expect(waking!.settingUp).toBe(true);
    const started = view({
      state: "running",
      issueVm: { provider: "acme-vm", state: "awake", phase: "ready", since: at(23), detail: null },
      attempts: [{ ...reused, state: "awake" }],
      runStartedAt: at(23),
    });
    expect(steps(started)).toEqual([
      ["reused", "done", "Reused a VM from an earlier issue"],
      ["runner_online", "done", "Runner online"],
      ["agent", "done", "Agent started"],
    ]);
  });
});

describe("issue VM view", () => {
  const queuedAt = at(0);
  const hetzner = (phase: StatusIssueVm["phase"], since: string, detail: string | null = null) =>
    ({
      provider: "hetzner",
      providerLabel: "Hetzner Cloud",
      state: "creating",
      phase,
      since,
      detail,
    }) satisfies StatusIssueVm;
  const vmAttempt = (change: Partial<StatusIssueVmAttempt> = {}) =>
    attempt({
      provider: "hetzner",
      providerLabel: "Hetzner Cloud",
      requestedAt: at(1),
      ...change,
    });

  function vmView(input: {
    state?: ItemState;
    issueVm?: StatusIssueVm;
    attempts?: StatusIssueVmAttempt[];
  }) {
    return issueVmPageView({
      state: input.state ?? "queued",
      issueVm: input.issueVm,
      attempts: input.attempts ?? [],
      run: undefined,
      generatedAt: NOW,
      timeline: [
        {
          at: queuedAt,
          kind: "transition",
          from: "planning",
          to: "queued",
          event: "x",
          reason: null,
          actor: null,
        },
      ],
      stateTimes: undefined,
    });
  }
  const rows = (shown: ReturnType<typeof vmView>) =>
    shown!.rows.map((row) => [row.name, row.status, row.ms === null ? "" : setupDuration(row.ms)]);

  test("durations read as whole seconds, as the setup rows show them", () => {
    expect(setupDuration(42_000)).toBe("42s");
    expect(setupDuration(65_000)).toBe("1m 05s");
    expect(setupDuration(2_400)).toBe("2s");
  });

  test("waiting for capacity names the workspace limit and the queue time", () => {
    const shown = vmView({
      issueVm: {
        provider: "unknown",
        state: "unknown",
        phase: "waiting",
        since: at(0, 30),
        detail: "Waiting for an issue VM: the workspace already has 4 of 4",
      },
    });
    expect(shown).toMatchObject({
      index: 0,
      failed: false,
      status: { kind: "waiting", glyph: "queued", label: "Waiting for an issue VM" },
      heading: "Waiting for capacity",
      message:
        "All 4 workspace VMs are in use. Paws will request a VM for this issue when a slot opens.",
      log: null,
    });
    expect(shown!.facts).toEqual([
      ["Provider", "Not chosen yet"],
      ["Workspace capacity", "4 of 4 in use"],
      ["Runner", "Not connected"],
    ]);
    expect(rows(shown)[0]).toEqual(["Wait for capacity", "waiting", "29m 30s"]);
    expect(
      rows(shown)
        .slice(1)
        .every(([, status, time]) => status === "pending" && time === ""),
    ).toBe(true);
    const slots = issueVmPageSlots(shown!, true);
    expect(slots.current).toBe("Queued at 10:00 UTC");
    expect(slots.main).toContain("Setup progress<small>0 of 8 complete</small>");
    expect(issueVmPageSlots(shown!, false).main).not.toContain("Setup progress");
  });

  test("an owner's limit reads as the owner's capacity", () => {
    const shown = vmView({
      issueVm: {
        provider: "unknown",
        state: "unknown",
        phase: "waiting",
        since: at(1),
        detail: "Waiting for an issue VM: its owner already has 2 of 2",
      },
    });
    expect(shown!.message).toStartWith("This issue's owner already has 2 of 2 issue VMs.");
    expect(shown!.facts[1]).toEqual(["Owner capacity", "2 of 2 in use"]);
  });

  test.each([
    ["requested", {}, 1, "Issue VM requested", "Request sent to Hetzner Cloud", "running"],
    ["creating", { createdAt: at(2) }, 2, "Creating issue VM", "Allocating the server", "running"],
    [
      "packages",
      { createdAt: at(2), packagesAt: at(3) },
      3,
      "Issue VM created",
      "Installing repository packages",
      "running",
    ],
    [
      "installing",
      { createdAt: at(2), packagesAt: at(3), runnerInstallAt: at(4) },
      4,
      "Installing the Paws runner",
      "Setting up the runner",
      "running",
    ],
    [
      "connecting",
      { createdAt: at(2), packagesAt: at(3), runnerInstallAt: at(4), runnerOnlineAt: at(5) },
      5,
      "Waiting for the runner to connect",
      "Connecting to Paws",
      "queued",
    ],
    [
      "online",
      { createdAt: at(2), packagesAt: at(3), runnerInstallAt: at(4), runnerOnlineAt: at(5) },
      6,
      "Issue VM online",
      "Waiting for the scheduler",
      "queued",
    ],
    [
      "ready",
      { createdAt: at(2), packagesAt: at(3), runnerInstallAt: at(4), runnerOnlineAt: at(5) },
      7,
      "Issue VM ready",
      "Starting the agent",
      "merged",
    ],
  ] as const)("phase %s is step %#", (phase, times, index, status, heading, glyph) => {
    const shown = vmView({
      issueVm: hetzner(phase, at(index + 1, 30)),
      attempts: [vmAttempt({ ...times, name: "paws-01abc" })],
    });
    expect(shown).toMatchObject({ index, heading, status: { label: status, glyph } });
    const statuses = shown!.rows.map((row) => row.status);
    expect(statuses.slice(0, index).every((entry) => entry === "done")).toBe(true);
    expect(statuses[index]).toBe([5, 6].includes(index) ? "waiting" : "in_progress");
    expect(statuses.slice(index + 1).every((entry) => entry === "pending")).toBe(true);
    expect(shown!.facts.some(([term]) => term === "VM name")).toBe(index >= 3);
    expect(shown!.facts.at(-1)).toEqual([
      "Runner",
      index >= 6 ? "Connected" : index === 5 ? "Connecting" : "Not connected",
    ]);
    expect(shown!.agent).toBe(
      index === 7
        ? "Starting on the connected runner."
        : "No turns yet. Agent spend begins with the first turn.",
    );
  });

  test("each finished step counts from its recorded start to the next one", () => {
    const shown = vmView({
      issueVm: hetzner("online", at(5, 40), "Waiting for a free runner slot"),
      attempts: [
        vmAttempt({
          createdAt: at(1, 3),
          packagesAt: at(1, 41),
          runnerInstallAt: at(2, 12),
          runnerOnlineAt: at(5, 32),
        }),
      ],
    });
    expect(rows(shown)).toEqual([
      ["Wait for capacity", "done", "1m 00s"],
      ["Request VM", "done", "3s"],
      ["Create VM", "done", "38s"],
      ["Install packages", "done", "31s"],
      ["Install runner", "done", "3m 20s"],
      ["Connect runner", "done", "8s"],
      ["Wait for scheduler", "waiting", "24m 20s"],
      ["Start agent", "pending", ""],
    ]);
    expect(shown!.message).toBe(
      "The runner is connected. The scheduler will start the agent automatically. Waiting for a free runner slot.",
    );
  });

  test("a repository without packages skips that step", () => {
    const shown = vmView({
      issueVm: hetzner("installing", at(3)),
      attempts: [vmAttempt({ createdAt: at(2), runnerInstallAt: at(3) })],
    });
    expect(rows(shown)[3]).toEqual(["Install packages", "skipped", ""]);
    expect(rows(shown)[2]).toEqual(["Create VM", "done", "1m 00s"]);
    expect(shown!.message).toBe("The server is running. Paws is setting up the runner on this VM.");
  });

  test("a runner that never connects fails with its log, and Paws replaces the VM", () => {
    const shown = vmView({
      issueVm: hetzner("failed", at(8)),
      attempts: [
        vmAttempt({
          state: "failed",
          createdAt: at(2),
          packagesAt: at(3),
          runnerInstallAt: at(4),
          runnerOnlineAt: at(6),
          endedAt: at(8),
          failure: "The runner did not connect within 2 minutes",
          name: "paws-01abc",
        }),
      ],
    });
    expect(shown).toMatchObject({
      index: 5,
      failed: true,
      status: { kind: "failed", glyph: "needs_human", label: "Issue VM setup failed" },
      heading: "Runner connection timed out",
      message:
        "The runner did not connect within 2 minutes. Paws will replace the VM automatically. The agent has not started.",
      replacement: null,
    });
    expect(shown!.log).toEqual({
      label: "Connection log",
      lines: [
        "10:01:00 UTC  VM requested",
        "10:02:00 UTC  VM created",
        "10:03:00 UTC  Package install started",
        "10:04:00 UTC  Runner install started",
        "10:06:00 UTC  Runner enrolled, waiting for its first connection",
        "10:08:00 UTC  The runner did not connect within 2 minutes",
      ],
    });
    expect(rows(shown)[5]).toEqual(["Connect runner", "failed", "2m 00s"]);
    expect(shown!.facts).toContainEqual(["Runner", "Timed out"]);
    const slots = issueVmPageSlots(shown!, true);
    expect(slots.main).toContain(
      '<div class="issue-vm-diagnostic"><details open><summary>Connection log</summary><pre>',
    );
    expect(slots.main).toContain("Setup progress<small>5 of 8 complete</small>");
    expect(slots.stages).toContain('data-issue-glyph="needs_human"');
  });

  test("a provider that never creates the VM fails at the request", () => {
    const shown = vmView({
      attempts: [
        vmAttempt({ state: "failed", endedAt: at(11), failure: "quota exceeded on hetzner" }),
      ],
    });
    expect(shown).toMatchObject({ index: 1, heading: "VM request failed" });
    expect(shown!.log!.label).toBe("Setup log");
    expect(shown!.facts).toContainEqual(["Runner", "Not connected"]);
  });

  test("a reused VM wakes instead of being created", () => {
    const shown = vmView({
      issueVm: { provider: "acme-vm", state: "asleep", phase: "waking", since: at(21) },
      attempts: [
        attempt({ state: "asleep", createdAt: at(1), runnerOnlineAt: at(2), reusedAt: at(20) }),
      ],
    });
    expect(shown).toMatchObject({ index: 5, heading: "Waking the issue VM" });
    expect(
      rows(shown)
        .slice(1, 5)
        .map(([, status]) => status),
    ).toEqual(["reused", "reused", "reused", "reused"]);
  });

  test("a VM whose agent started is not shown as the VM view", () => {
    expect(
      issueVmPageView({
        state: "running",
        issueVm: hetzner("ready", at(8)),
        attempts: [vmAttempt({ state: "awake", createdAt: at(2), runnerOnlineAt: at(5) })],
        run: { startedAt: at(8) },
        generatedAt: NOW,
        timeline: [],
        stateTimes: undefined,
      }),
    ).toBeNull();
  });
});

describe("issue page VM setup", () => {
  function page(
    mode: "simple" | "detailed",
    issueVm: StatusIssueVm,
    attempts: unknown[],
    state: ItemState = "queued",
  ) {
    const data = pageData(fullStatusFixture(), { view: "issues", id: "ENG-101" });
    const parsed = parseIssueDetailResponse(
      JSON.parse(
        JSON.stringify({
          ...data.issue,
          generatedAt: NOW,
          issue: { ...data.issue!.issue, state },
          issueVm,
          issueVmAttempts: attempts,
        }),
      ),
    );
    if (!parsed.ok) throw new Error(parsed.error);
    return render({
      ...data,
      phase: "ready",
      error: null,
      engineUrl: null,
      issue: parsed.response,
      issueViewMode: mode,
    }).content as string;
  }

  const slot = (html: string, name: string) => {
    const start = html.indexOf(`data-issue-slot="${name}"`);
    return html.slice(start, html.indexOf("data-issue-slot=", start + 20));
  };

  test("while the VM is set up the VM view replaces agent work in both views", () => {
    for (const mode of ["simple", "detailed"] as const) {
      const html = page(
        mode,
        { provider: "acme-vm", state: "creating", phase: "installing", since: at(5), detail: null },
        [attempt({ createdAt: at(3), runnerInstallAt: at(5) })],
      );
      expect(slot(html, "status")).toContain("<span>Installing the Paws runner</span>");
      const stages = slot(html, "stages");
      expect([...stages.matchAll(/data-stage="([a-z]+)"/g)].map((match) => match[1])).toEqual([
        "vm",
        "implementation",
        "verification",
        "merge",
      ]);
      expect(stages).toContain('data-stage="vm" data-stage-state="current" aria-current="step"');
      const main = slot(html, "main");
      expect(main).toContain('id="issue-vm-heading">Setting up the runner</h2>');
      expect(main).not.toContain("Agent transcript");
      expect(main).not.toContain('id="issue-vm-heading">Issue VM setup</h2>');
      expect(html).not.toContain('id="execution-controls"');
      expect(main.includes("Setup progress")).toBe(mode === "detailed");
      expect(html).toContain('<aside class="issue-rail issue-vm-rail" aria-label="Issue VM"');
    }
  });

  test("a running item whose replacement VM is still connecting shows VM setup, not work", () => {
    const html = page(
      "detailed",
      { provider: "harbor", state: "awake", phase: "connecting", since: at(20), detail: null },
      [
        attempt({ provider: "harbor", state: "failed", runnerOnlineAt: at(3), endedAt: at(9) }),
        attempt({
          attempt: 2,
          provider: "harbor",
          state: "awake",
          requestedAt: at(12),
          createdAt: at(15),
          runnerInstallAt: at(17),
          runnerOnlineAt: at(19),
        }),
      ],
      "running",
    );
    expect(slot(html, "stages")).not.toContain(
      'data-stage="implementation" data-stage-state="current"',
    );
    expect(html).toContain("Paws replaced the failed VM automatically with attempt 2.");
    expect(html).toContain('data-vm-phase="runner_connect" data-vm-phase-state="waiting"');
    expect(html).toContain("<dt>Attempt</dt><dd>2</dd>");
    expect(html).toContain("<dt>Runner</dt><dd>Connecting</dd>");
  });

  test("the contract rejects an attempt with an unknown state", () => {
    const data = pageData(fullStatusFixture(), { view: "issues", id: "ENG-101" });
    const parsed = parseIssueDetailResponse(
      JSON.parse(
        JSON.stringify({ ...data.issue, issueVmAttempts: [attempt({ state: "gone" as never })] }),
      ),
    );
    expect(parsed.ok).toBe(false);
  });
});

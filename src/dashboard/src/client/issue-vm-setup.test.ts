import { describe, expect, test } from "bun:test";
import { fullStatusFixture, pageData } from "../../test/fixtures";
import {
  parseIssueDetailResponse,
  type ItemState,
  type StatusIssueVm,
  type StatusIssueVmAttempt,
} from "../contract";
import { issueVmSetupSection, issueVmSetupView, type IssueVmSetupView } from "./issue-vm-setup";
import { render } from "./render";

const NOW = "2026-12-21T10:30:00.000Z";
const at = (minute: number, second = 0) =>
  `2026-12-21T10:${String(minute).padStart(2, "0")}:${String(second).padStart(2, "0")}.000Z`;

function attempt(change: Partial<StatusIssueVmAttempt> = {}): StatusIssueVmAttempt {
  return {
    attempt: 1,
    provider: "exe-dev",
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
      provider: "exe-dev",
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
        provider: "exe-dev",
        state: "awake",
        phase: "online",
        since: at(7),
        detail: "Its issue VM is online: waiting for its slot to free up.",
      },
      attempts: [online],
      // A run that started before this runner came online is not this VM's agent.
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
      issueVm: { provider: "exe-dev", state: "awake", phase: "ready", since: at(8), detail: null },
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
        provider: "exe-dev",
        state: "failed",
        phase: "failed",
        since: at(10),
        detail: "exe.dev did not create the VM within 10 minutes",
      },
      attempts: [
        attempt({
          state: "failed",
          endedAt: at(10),
          failure: "exe.dev did not create the VM within 10 minutes",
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
        detail: "exe.dev did not create the VM within 10 minutes",
      }),
    ]);
    const html = issueVmSetupSection(setup, false);
    expect(html).toContain("exe.dev did not create the VM within 10 minutes");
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
      issueVm: { provider: "boat", state: "awake", phase: "ready", since: at(25), detail: null },
      attempts: [
        attempt({
          provider: "boat",
          state: "failed",
          createdAt: at(2),
          runnerInstallAt: at(4),
          endedAt: at(6),
          failure: "The runner never connected",
        }),
        attempt({
          attempt: 2,
          provider: "boat",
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
        provider: "exe-dev",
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
      issueVm: { provider: "exe-dev", state: "awake", phase: "ready", since: at(23), detail: null },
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

  test("the section renders in the main slot and implementation is not shown as started", () => {
    for (const mode of ["simple", "detailed"] as const) {
      const html = page(
        mode,
        { provider: "exe-dev", state: "creating", phase: "installing", since: at(5), detail: null },
        [attempt({ createdAt: at(3), runnerInstallAt: at(5) })],
      );
      const main = html.slice(html.indexOf('data-issue-slot="main"'));
      expect(main).toContain('id="issue-vm-heading">Issue VM setup</h2>');
      expect(main).toContain('data-vm-step="runner_install" data-vm-step-state="current"');
      expect(main).toContain('data-vm-step="agent" data-vm-step-state="upcoming"');
    }
  });

  test("a running item whose replacement VM is still connecting shows VM setup, not work", () => {
    const html = page(
      "simple",
      { provider: "boat", state: "awake", phase: "connecting", since: at(20), detail: null },
      [
        attempt({ provider: "boat", state: "failed", runnerOnlineAt: at(3), endedAt: at(9) }),
        attempt({
          attempt: 2,
          provider: "boat",
          state: "awake",
          requestedAt: at(12),
          createdAt: at(15),
        }),
      ],
      "running",
    );
    const stage = html.match(/<li data-stage="implementation"[^]*?<\/li>/)?.[0] ?? "";
    expect(stage).toContain('data-stage-state="current"');
    expect(stage).toContain("Setting up VM");
    expect(stage).not.toContain("In progress");
    expect(html).toContain("Paws replaced the failed VM automatically with attempt 2.");
    expect(html).toContain('data-vm-attempt="1" data-vm-attempt-state="needs_human"');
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

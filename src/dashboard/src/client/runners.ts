import { journalCaught } from "../journal";
import { renderMarkup } from "./theme";
import type { ItemState } from "../contract";
import { durationLabel, esc, skillVersionLabel, waitingLabel } from "./format";
import { detailGlyph } from "./issue-detail";
import { keyboardFooter, toolbar } from "./ui/design-markup";
import { readCsrfToken } from "./csrf";
import { routeHref } from "./route";
import { livePoll } from "./poll";
import { hostEnrollmentCommand } from "./host-command";
import { issueVmProviderLabel, issueVmsMarkup, type IssueVmRow } from "./issue-vms";
import type { VmProviderStatus } from "./vm-provider-catalogue";

/** The runner list refreshes this often while the page is visible. */
export const RUNNER_POLL_MS = 10_000;
/** Runners heartbeat this often. */
export const RUNNER_HEARTBEAT_MS = 15_000;
/** Four missed beats mark a runner offline. */
export const RUNNER_OFFLINE_MS = 4 * RUNNER_HEARTBEAT_MS;
/** Runner metrics older than two heartbeats are shown as stale. */
export const RUNNER_STALE_MS = 2 * RUNNER_HEARTBEAT_MS;

type RunnerStatus = "active" | "paused" | "draining" | "revoked";
export type Runner = {
  id: string;
  name: string;
  ownerUserId: string;
  /** The owner's display name; older Paws releases do not send it. */
  ownerName?: string | null;
  status: RunnerStatus;
  isolation?: string;
  hostWarnings?: readonly string[];
  hasRunWork?: boolean;
  metrics: {
    cpuPercent: number | null;
    /** Online CPUs; older runners do not report it. */
    cpuCount?: number | null;
    memoryTotalBytes: number | null;
    memoryAvailableBytes: number | null;
    load1: number | null;
    load5: number | null;
    load15: number | null;
    diskTotalBytes: number | null;
    diskFreeBytes: number | null;
    /** Processes of the runner user outside any run; older runners do not report them. */
    strayProcesses?: StrayProcess[] | null;
    reportedAt: number;
  } | null;
  os: { id: string | null; version: string | null } | null;
  version: string | null;
  agentUser?: "runner" | "paws-agent" | null;
  idle: boolean;
  helpersUndelivered?: boolean;
  unhealthy?: string | null;
  slots?: { used: number; total: number };
  priority?: number;
  /** Desired is chosen in Paws; applied and ceiling are what the runner last reported. */
  concurrency?: { desired: number | null; applied: number; ceiling: number | null } | null;
  /** Sessions with a live work lease on this runner, oldest first. */
  running?: RunningSession[];
  skills?: RunnerSkill[];
  /** Runtimes mise installed for tasks on this runner; older Paws releases do not list them. */
  runtimes?: RunnerRuntime[];
  /** Coding agent versions the runner reports; older Paws releases do not list them. */
  codingAgents?: RunnerCodingAgent[];
  agents?: AgentSignIn[];
  repositories?: { admin: string[] | null; host: string[] | null };
  /** Queued items held for this runner's slots; older Paws releases do not send it. */
  pinned?: number;
};
export type RunnerCodingAgent = {
  agent: string;
  current: string | null;
  pending: {
    version: string;
    status: "requested" | "installing" | "waiting" | "failed";
    sessions: number | null;
    error: string | null;
    requestedAt: number;
  } | null;
  reportedAt: number | null;
};
export type RunnerRuntime = {
  tool: string;
  version: string;
  status: "installed" | "failed";
  error: string | null;
  reportedAt: number;
};
export type RunnerSkill = {
  name: string;
  version: string;
  installedVersion: string | null;
  state: "up_to_date" | "installing" | "out_of_date" | "failed";
  error: string | null;
  waiting?: number | null;
  reportedAt: number | null;
};
/** Per agent: the newest version Paws offers runners, and each version it refused with why. */
export type AgentCatalogEntry = {
  agent: string;
  offered: string | null;
  refused: { version: string; reason: string }[];
  checkedAt: number;
};
export type StrayProcess = { pid: number; name: string; ageSeconds: number; cpuPercent: number };
export type RunningSession = {
  runId: string;
  identifier: string;
  title: string;
  phase: "working" | "closeout" | "fixing" | "merging";
  startedAt: number;
  /** The runner can hand it over now; older Paws releases do not say. */
  movable?: boolean;
  /** Its move off this runner, with the reason it waits or stayed. */
  move?: { status: "moving" | "waiting" | "stayed"; reason: string | null } | null;
};
type TestCapacity = { cpus: number; memoryGb: number };
export type HostPolicy = {
  ownerUserId: string;
  fixSlots?: number;
  testLane?: TestCapacity & { capacity: TestCapacity & { override: TestCapacity | null } };
};
type Session = { userId: string; role: string };
type AddChoice = "personal" | "vm" | "vm_host";
type WorkspaceMember = { id: string; name: string; active?: number; revokedAt?: number | null };
const VM_HOST_FIELDS = [
  ["vmVcpus", "vCPUs per VM", 1, 32],
  ["vmMemoryGb", "Memory per VM (GB)", 1, 128],
  ["vmDiskGb", "Disk per VM (GB)", 10, 500],
] as const;

function addRunnerMembers(members: readonly WorkspaceMember[], self: string): WorkspaceMember[] {
  const active = members.filter((member) => member.revokedAt == null && member.active !== 0);
  return active.sort(
    (a, b) => Number(b.id === self) - Number(a.id === self) || a.name.localeCompare(b.name),
  );
}
export type Usage = {
  commandId: string;
  runnerId: string;
  runnerName: string;
  runId: string | null;
  identifier?: string | null;
  title?: string | null;
  agent: string | null;
  resolvedModel: string | null;
  /** The model entry's label, such as "Opus 5.5 · 1M context". */
  modelLabel?: string | null;
  purpose: string;
  outcome: string | null;
  startedAt: number;
  endedAt: number | null;
  accountLabel?: string | null;
  accountNamed?: boolean | null;
  accountPolicyRevision?: string | null;
  accountFallback?: string | null;
};
/** What Paws returns when a member asks to add a host. */
export type HostEnrollment = {
  token: string;
  expiresAt: number;
  name: string;
  config: {
    controlPlaneUrl: string;
    runnerApiUrl: string;
  } | null;
};

/** The member's exe.dev VM as `GET /api/runners/vm` describes it. */
type StepState = "done" | "running" | "failed" | "pending";
export type MemberVmDeleteStep = "drain" | "tailnet" | "revoke" | "destroy" | "clear";
export type MemberVm = {
  id: string;
  vmName: string;
  provider?: "exe-dev" | "boat";
  /** The pool chosen in Create VM or moved to. Null: `[member_vm] pool` when it was created. */
  pool?: string | null;
  userId?: string;
  ownerName?: string | null;
  step: "create" | "install" | "enroll" | "health" | "ready";
  failure: string | null;
  runnerId: string | null;
  size: { vcpus: number | null; memoryGb: number | null; diskGb: number | null } | null;
  steps: {
    step: "create" | "install" | "enroll" | "health";
    state: StepState;
    elapsedMs: number | null;
  }[];
  deleting?: {
    step: MemberVmDeleteStep;
    failure: string | null;
    blocked: { itemId: string; identifier: string; title: string }[];
    force: boolean;
    steps: { step: MemberVmDeleteStep; state: StepState; elapsedMs: number | null }[];
  } | null;
};
/** `[member_vm]` in config.toml. A missing field is exe.dev's default. */
export type MemberVmSize = {
  cpu?: number;
  memoryGb?: number;
  diskGb?: number;
  image?: string;
  pool?: string;
};
/** One exe.dev pool from `pool list`, as `GET /api/runners/vm/pools` answers it. */
export type ExeDevPool = { name: string; region: string | null; status: string | null };
/** exe.dev's pools: not loaded yet, listed, or exe.dev's reason it could not list them. */
export type PoolList =
  | { state: "loading" }
  | { state: "listed"; pools: ExeDevPool[] }
  | { state: "failed"; error: string };
export type MemberVmState =
  | { available: false }
  | {
      available: true;
      vm: MemberVm | null;
      vms?: MemberVm[];
      size?: MemberVmSize;
      creationProvider?: { id: "exe-dev" | "boat"; label: string };
    };

/** The size Create VM asks exe.dev for, next to the button. */
export function memberVmSizeMarkup(size: MemberVmSize | undefined): string {
  if (size === undefined) return "";
  const parts = [
    size.cpu === undefined ? "default CPUs" : `${size.cpu} ${size.cpu === 1 ? "CPU" : "CPUs"}`,
    size.memoryGb === undefined ? "default memory" : `${size.memoryGb} GB memory`,
    size.diskGb === undefined ? "default disk" : `${size.diskGb} GB disk`,
    ...(size.image === undefined ? [] : [`image ${size.image}`]),
  ];
  const { pool, ...flags } = size;
  const text = Object.values(flags).every((value) => value === undefined)
    ? "exe.dev's default size"
    : parts.join(" · ");
  const placed =
    pool === undefined
      ? esc("the exe.dev team's default placement")
      : `exe.dev pool <b class="mono">${esc(pool)}</b>`;
  return `<p class="muted" id="vm-create-size">Create VM uses ${esc(text)}, in ${placed}. Admins change the defaults in <a href="${routeHref({ view: "workspace", page: "issue-vms" })}#vm-sizes">Workspace › Issue VMs</a>.</p>`;
}

function reportedVmSizeMarkup(vm: MemberVm | undefined): string {
  const size = vm?.size;
  const reported = size
    ? [
        size.vcpus === null ? "" : `${size.vcpus} vCPU`,
        size.memoryGb === null ? "" : `${size.memoryGb} GB`,
        size.diskGb === null ? "" : `${size.diskGb} GB disk`,
      ]
        .filter(Boolean)
        .join(" · ")
    : "";
  const label = reported || (vm?.step === "ready" ? "Size not reported yet" : "");
  return label
    ? `<div class="text-xs text-muted-foreground" data-member-vm-size>${esc(label)}</div>`
    : "";
}

function poolLabel(pool: ExeDevPool): string {
  return [pool.name, pool.region, pool.status].filter(Boolean).join(" · ");
}

/** The pool for the next Create VM: `[member_vm] pool` first, then the others from `pool list`. */
export function memberVmPoolMarkup(
  configured: string | undefined,
  pools: PoolList,
  view: { choice: string; busy: boolean },
): string {
  if (pools.state === "loading") return '<p class="muted">Listing exe.dev pools…</p>';
  if (pools.state === "failed")
    return `<p class="muted" data-vm-pools-error>exe.dev pools could not be listed: ${esc(pools.error)}</p>`;
  const others = pools.pools.filter((pool) => pool.name !== configured);
  if (others.length === 0) return "";
  const first =
    configured === undefined ? "Team default placement" : `${configured} ([member_vm] pool)`;
  const options = others
    .map(
      (pool) =>
        `<option value="${esc(pool.name)}"${pool.name === view.choice ? " selected" : ""}>${esc(poolLabel(pool))}</option>`,
    )
    .join("");
  return `<div class="settings-field"><label for="vm-create-pool">Pool for this VM</label><select id="vm-create-pool" data-vm-pool data-focus="vm-pool"${view.busy ? " disabled" : ""}><option value=""${view.choice ? "" : " selected"}>${esc(first)}</option>${options}</select></div>`;
}

/**
 * Move to pool on a VM's runner page: exe.dev's `pool adopt`. Left out once exe.dev refused the
 * token, with exe.dev's words in its place.
 */
export function memberVmMoveMarkup(
  vm: MemberVm,
  pools: PoolList,
  view: { busy: boolean; denied: string | null },
): string {
  if (view.denied !== null)
    return `<p class="muted" data-vm-move-denied>Move to pool is not available: ${esc(view.denied)}</p>`;
  if (pools.state !== "listed" || vm.deleting) return "";
  const others = pools.pools.filter((pool) => pool.name !== vm.pool);
  if (others.length === 0) return "";
  const id = esc(vm.id);
  const disabled = view.busy ? " disabled" : "";
  const options = others
    .map((pool) => `<option value="${esc(pool.name)}">${esc(poolLabel(pool))}</option>`)
    .join("");
  return `<form class="row" data-vm-move="${id}"><label class="sr-only" for="vm-move-${id}">Pool</label><select id="vm-move-${id}" name="pool" data-focus="vm-move:${id}"${disabled}>${options}</select><button class="btn" type="submit" data-focus="vm-move:${id}:save"${disabled}>Move to pool</button></form><p class="muted">exe.dev moves the VM with <span class="mono">pool adopt</span>. The move can take several minutes and needs an exe.dev team admin token.</p>`;
}

const VM_STEPS: Record<MemberVm["steps"][number]["step"], string> = {
  create: "Create the VM",
  install: "Install the runner",
  enroll: "Enroll with Paws",
  health: "First heartbeat",
};
const VM_STATES: Record<MemberVm["steps"][number]["state"], [string, string]> = {
  done: ["ok", "Done"],
  running: ["running", "Running"],
  failed: ["bad", "Failed"],
  pending: ["", "Waiting"],
};

const memberVmProviderLabel = (vm: MemberVm) => issueVmProviderLabel(vm.provider ?? "exe-dev");

const VM_DELETE_STEPS: Record<MemberVmDeleteStep, string> = {
  drain: "Stop new work",
  tailnet: "Leave the tailnet",
  revoke: "Revoke the runner",
  destroy: "Destroy the VM",
  clear: "Clear the record",
};

function deleteButton(vm: MemberVm, busy: boolean): string {
  return `<button class="btn" data-vm-delete="${esc(vm.id)}" aria-haspopup="dialog" data-focus="vm-delete:${esc(vm.id)}"${busy ? " disabled" : ""}>Delete VM</button>`;
}

export function memberVmDeleteDialogMarkup(vm: MemberVm, view: { busy: boolean }): string {
  const name = esc(vm.vmName);
  const disabled = view.busy ? " disabled" : "";
  return `<dialog id="vm-delete-dialog" aria-labelledby="vm-delete-heading" aria-describedby="vm-delete-detail"><div class="dialog-body"><h2 id="vm-delete-heading">Delete VM <span class="mono">${name}</span>?</h2><p id="vm-delete-detail"><b class="mono">${name}</b> will be destroyed on ${esc(memberVmProviderLabel(vm))}, with everything on its disk, and its runner removed from Paws.</p><p class="muted">An item running on the runner stops the delete and is named here. You can then wait for it or force the delete, which stops the item.</p><div class="settings-actions"><button class="btn" data-vm-delete-cancel data-focus="vm-delete-cancel">Cancel</button><button class="btn primary" data-vm-delete-confirm="${esc(vm.id)}" data-focus="vm-delete-confirm"${disabled}>Delete VM</button></div></div></dialog>`;
}

export function memberVmDeleteMarkup(vm: MemberVm, view: { busy: boolean; title: string }): string {
  const deleting = vm.deleting!;
  const id = esc(vm.id);
  const blocked = deleting.failure !== null && deleting.blocked.length > 0;
  const rows = deleting.steps
    .map((entry) => {
      const [tone, label] = VM_STATES[entry.state];
      const time =
        entry.elapsedMs === null
          ? ""
          : `<span class="muted" data-vm-elapsed>${esc(durationLabel(entry.elapsedMs))}</span>`;
      const error =
        entry.state === "failed" && !blocked
          ? `<p class="runner-skill-error" role="alert">${esc(deleting.failure ?? "The step failed without a reason.")}</p>`
          : "";
      return `<li class="runner-skill" data-vm-delete-step="${esc(entry.step)}" data-vm-state="${esc(entry.state)}"><span class="runner-skill-name"><b>${esc(VM_DELETE_STEPS[entry.step])}</b>${time}</span><span class="runner-state ${tone}">${esc(blocked && entry.state === "failed" ? "Blocked" : label)}</span>${error}</li>`;
    })
    .join("");
  const disabled = view.busy ? " disabled" : "";
  const tasks = deleting.blocked
    .map((task) => `<li><b class="mono">${esc(task.identifier)}</b> ${esc(task.title)}</li>`)
    .join("");
  const status = blocked
    ? `<div role="alert"><p>${deleting.blocked.length === 1 ? "This item is" : "These items are"} still running on the VM:</p><ul data-vm-delete-blocked>${tasks}</ul><p class="muted">Retry once ${deleting.blocked.length === 1 ? "it ends" : "they end"}, or force the delete. Force delete stops ${deleting.blocked.length === 1 ? "the item" : "each item"} the way Stop does.</p></div>`
    : deleting.failure !== null
      ? '<p class="muted">Retry resumes from the failed step.</p>'
      : `<p class="muted">Paws drains the runner, removes it and destroys the VM on ${esc(memberVmProviderLabel(vm))}.</p>`;
  const actions =
    deleting.failure === null
      ? ""
      : `<div class="settings-actions"><button class="btn primary" data-vm-delete-retry="${id}" data-focus="vm-delete-retry:${id}"${disabled}>Retry</button>${blocked && !deleting.force ? `<button class="btn" data-vm-delete-force="${id}" data-focus="vm-delete-force:${id}"${disabled}>Force delete</button>` : ""}</div>`;
  const pill = blocked
    ? '<span class="runner-state warn">Blocked</span>'
    : deleting.failure !== null
      ? '<span class="runner-state bad">Delete failed</span>'
      : '<span class="runner-state running">Deleting</span>';
  return `<section class="runner-panel" data-member-vm-delete="${esc(deleting.step)}" aria-labelledby="vm-delete-progress-${id}"><div class="between"><h2 id="vm-delete-progress-${id}" tabindex="-1" data-focus="vm-delete-progress:${id}">${esc(view.title)} <span class="mono">${esc(vm.vmName)}</span></h2>${pill}</div>${reportedVmSizeMarkup(vm)}${status}<ul class="runner-skill-list" role="list" aria-label="VM delete steps">${rows}</ul>${actions}</section>`;
}

export function runnerVmMarkup(
  vm: MemberVm,
  view: { busy: boolean; pools?: PoolList; denied?: string | null },
): string {
  if (vm.deleting) return memberVmDeleteMarkup(vm, { busy: view.busy, title: "Deleting VM" });
  const pool =
    vm.provider !== "boat" && vm.pool
      ? ` It is in exe.dev pool <b class="mono">${esc(vm.pool)}</b>.`
      : "";
  const move =
    vm.provider !== "boat" && view.pools
      ? memberVmMoveMarkup(vm, view.pools, { busy: view.busy, denied: view.denied ?? null })
      : "";
  return `<section class="runner-panel" aria-labelledby="runner-vm-${esc(vm.id)}"><div class="between"><h2 id="runner-vm-${esc(vm.id)}">${esc(memberVmProviderLabel(vm))} VM <span class="mono">${esc(vm.vmName)}</span></h2>${deleteButton(vm, view.busy)}</div>${reportedVmSizeMarkup(vm)}<p class="muted">Created with Create VM. Deleting it destroys the VM on ${esc(memberVmProviderLabel(vm))} and removes this runner from Paws.${pool}</p>${move}</section>`;
}

export function memberVmMarkup(
  vm: MemberVm,
  view: { busy: boolean; runner: Pick<Runner, "status"> | null; own: boolean },
): string {
  const owner = view.own ? "your VM" : vm.ownerName ? `${vm.ownerName}'s VM` : "VM";
  if (vm.deleting) return memberVmDeleteMarkup(vm, { busy: view.busy, title: `Deleting ${owner}` });
  const removed =
    view.own && vm.step === "ready" && (view.runner === null || view.runner.status === "revoked");
  if (vm.step === "ready" && !removed) return "";
  const id = esc(vm.id);
  const rows = vm.steps
    .map((entry) => {
      const [tone, label] = VM_STATES[entry.state];
      const time =
        entry.elapsedMs === null
          ? ""
          : `<span class="muted" data-vm-elapsed>${esc(durationLabel(entry.elapsedMs))}</span>`;
      const error =
        entry.state === "failed"
          ? `<p class="runner-skill-error" role="alert">${esc(vm.failure ?? "The step failed without a reason.")}</p>`
          : "";
      return `<li class="runner-skill" data-vm-step="${esc(entry.step)}" data-vm-state="${esc(entry.state)}"><span class="runner-skill-name"><b>${esc(VM_STEPS[entry.step])}</b>${time}</span><span class="runner-state ${tone}">${esc(label)}</span>${error}</li>`;
    })
    .join("");
  const label = vm.failure !== null ? "Retry" : removed ? "Enroll again" : "";
  const retry =
    label && view.own
      ? `<button class="btn primary" data-vm-retry="${id}" data-focus="vm-retry:${id}"${view.busy ? " disabled" : ""}>${label}</button>`
      : "";
  const status = removed
    ? "<p>The runner on this VM was removed. Enroll the VM again to add it as a new runner.</p>"
    : vm.failure === null
      ? '<p class="muted">Paws creates the VM, installs the runner and enrolls it for you. This takes a few minutes.</p>'
      : '<p class="muted">Retry resumes from the failed step.</p>';
  const pill = removed
    ? '<span class="runner-state warn">Removed</span>'
    : vm.failure === null
      ? '<span class="runner-state running">Setting up</span>'
      : '<span class="runner-state bad">Failed</span>';
  const title = owner.charAt(0).toUpperCase() + owner.slice(1);
  return `<section class="runner-panel" data-member-vm="${esc(vm.step)}" aria-labelledby="member-vm-heading-${id}"><div class="between"><h2 id="member-vm-heading-${id}" tabindex="-1" data-focus="vm-heading:${id}">${esc(title)} <span class="mono">${esc(vm.vmName)}</span></h2>${pill}</div>${reportedVmSizeMarkup(vm)}${status}<ul class="runner-skill-list" role="list" aria-label="VM setup steps">${rows}</ul><div class="settings-actions">${retry}${deleteButton(vm, view.busy)}</div></section>`;
}

const AGENT_LABELS: Record<string, string> = {
  claude: "Claude",
  codex: "Codex",
  grok: "Grok",
  opencode: "OpenCode",
};

/** Negative when `a` is older than `b`; null when either is not a dotted version. */
export function compareVersions(a: string, b: string): number | null {
  const parts = (value: string) => /^\D*(\d+(?:\.\d+)*)/.exec(value)?.[1]?.split(".").map(Number);
  const left = parts(a);
  const right = parts(b);
  if (!left || !right) return null;
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference !== 0) return Math.sign(difference);
  }
  return 0;
}

export function runnerOnline(runner: Runner, now: number): boolean {
  const seen = runner.metrics?.reportedAt;
  return runner.status !== "revoked" && seen !== undefined && now - seen <= RUNNER_OFFLINE_MS;
}

function bytes(value: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let size = value;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit++;
  }
  return `${size >= 10 || unit === 0 ? Math.round(size) : size.toFixed(1)} ${units[unit]}`;
}

function updateAvailable(runner: Runner, serverVersion: string | null): boolean {
  return (
    runner.version !== null &&
    serverVersion !== null &&
    (compareVersions(runner.version, serverVersion) ?? 0) < 0
  );
}

function availability(runner: Runner, now: number): [string, string] {
  if (runner.status === "revoked") return ["bad", "Revoked"];
  if (!runnerOnline(runner, now)) return ["bad", "Offline"];
  if (runner.unhealthy) return ["bad", "Unhealthy"];
  if (runner.helpersUndelivered) return ["bad", "Not picking up helper commands"];
  const running = runner.running?.length ?? 0;
  if (running) return ["running", `Running ${running}`];
  return runner.idle ? ["ok", "Idle"] : ["running", "Busy"];
}

type GlyphName = "idle" | "running" | "offline" | "paused" | "draining" | "drained" | "revoked";
const RING = '<circle cx="7" cy="7" r="5.2"/>';
const DISC = '<circle cx="7" cy="7" r="6" fill="currentColor" stroke="none"/>';
const GLYPHS: Record<GlyphName, [tone: string, shape: string]> = {
  idle: ["queued", RING],
  running: [
    "running",
    `${RING}<path d="M7 3.6a3.4 3.4 0 010 6.8z" fill="currentColor" stroke="none"/>`,
  ],
  offline: ["human", `${DISC}<path d="m5 5 4 4m0-4-4 4" stroke="var(--g0)"/>`],
  paused: ["stopped", `${RING}<path d="M5.7 5.2v3.6m2.6-3.6v3.6"/>`],
  draining: ["awaiting", `${RING}<path d="M7 4.6v4.6M5.2 7.6 7 9.4l1.8-1.8"/>`],
  drained: ["merged", `${DISC}<path d="m4.4 7.2 1.9 1.9 3.3-3.8" stroke="var(--g0)"/>`],
  revoked: ["stopped", `${RING}<path d="m4.6 9.4 4.8-4.8"/>`],
};

function glyphMarkup(name: GlyphName, label = ""): string {
  const [tone, shape] = GLYPHS[name];
  return `<span class="runner-glyph" data-runner-glyph="${name}"><svg class="ds-glyph ds-glyph-${tone}" viewBox="0 0 14 14" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">${shape}</svg>${label ? `<span class="sr-only">${esc(label)}</span>` : ""}</span>`;
}

function runnerGlyph(runner: Runner, now: number): GlyphName {
  if (runner.status === "revoked") return "revoked";
  if (!runnerOnline(runner, now) || runner.unhealthy || runner.helpersUndelivered) return "offline";
  if (runnerDrained(runner)) return "drained";
  if (runner.status === "draining") return "draining";
  if (runner.status === "paused") return "paused";
  return runner.running?.length || !runner.idle ? "running" : "idle";
}

const AGENT_UPDATES_PATH = "/api/settings/agent-updates";
const RUNNER_PRICES_PATH = "/api/settings/runner-prices";
type AgentUpdateDraft = {
  newRunners: boolean;
  daily: boolean;
  hourUtc: number;
  agents: Record<string, boolean>;
};
type AgentUpdateSettings = AgentUpdateDraft & { agentNames: string[]; lastDaily: string | null };

function agentUpdatesDirty(saved: AgentUpdateSettings, draft: AgentUpdateDraft): boolean {
  return (
    draft.newRunners !== saved.newRunners ||
    draft.daily !== saved.daily ||
    draft.hourUtc !== saved.hourUtc ||
    saved.agentNames.some((agent) => draft.agents[agent] !== saved.agents[agent])
  );
}

function nextAgentUpdate(hour: number, lastDaily: string | null, now: number): Date {
  const next = new Date(now);
  next.setUTCHours(hour, 0, 0, 0);
  if (next.toISOString().slice(0, 10) === lastDaily || now >= next.getTime() + 3_600_000)
    next.setUTCDate(next.getUTCDate() + 1);
  return next;
}

function agentUpdatesMarkup(
  saved: AgentUpdateSettings | null,
  draft: AgentUpdateDraft | null,
  busy: boolean,
  now: number,
): string {
  const heading =
    '<section class="flex min-w-0 flex-col gap-3 border-t border-border pt-3" aria-labelledby="agent-updates-heading"><h3 id="agent-updates-heading">Agent updates</h3>';
  if (!saved)
    return `${heading}<p class="muted">Agent update settings are unavailable.</p></section>`;
  const values = draft ?? saved;
  const disabled = busy ? " disabled" : "";
  const toggle = (name: string, label: string, on: boolean) =>
    `<label class="settings-inherit"><input type="checkbox" role="switch" data-agent-update-switch name="${esc(name)}" data-focus="updates:${esc(name)}"${on ? " checked" : ""}${disabled}><span>${esc(label)}</span></label>`;
  const utc = (hour: number) => `${String(hour).padStart(2, "0")}:00 UTC`;
  const local = (date: Date) =>
    date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit", timeZoneName: "short" });
  const selectedTime = nextAgentUpdate(values.hourUtc, saved.lastDaily, now);
  const next = nextAgentUpdate(saved.hourUtc, saved.lastDaily, now);
  const nextLabel =
    saved.daily && Object.values(saved.agents).some(Boolean)
      ? `next ${next.toLocaleDateString()} at ${local(next)} (${utc(saved.hourUtc)})`
      : "next run unscheduled";
  const options = Array.from(
    { length: 24 },
    (_, hour) =>
      `<option value="${hour}"${hour === values.hourUtc ? " selected" : ""}>${utc(hour)}</option>`,
  ).join("");
  return `${heading}<form class="flex min-w-0 flex-col gap-3" data-agent-updates>
    ${toggle("newRunners", "Update new runners to the newest agents", values.newRunners)}
    ${toggle("daily", "Update all runners daily", values.daily)}
    <div class="flex w-full max-w-[400px] flex-col gap-2"><label for="agent-updates-hour">Daily update hour</label><select id="agent-updates-hour" name="hourUtc" data-focus="updates:hour" aria-describedby="agent-updates-local"${disabled}>${options}</select><span id="agent-updates-local" class="text-xs text-muted-foreground">${esc(local(selectedTime))} local time</span></div>
    <div class="row wrap" role="group" aria-label="Agents to update">${saved.agentNames.map((agent) => toggle(`agent:${agent}`, AGENT_LABELS[agent] ?? agent, values.agents[agent] === true)).join("")}</div>
    <p class="muted">Last daily run ${esc(saved.lastDaily ?? "never")} · ${esc(nextLabel)}</p>
    <div class="settings-actions"><button class="btn primary" type="submit"${busy || !agentUpdatesDirty(saved, values) ? " disabled" : ""}>Save</button></div>
    </form></section>`;
}

/** The header button that opens the coding agent versions dialog, with how many agents are behind. */
export function codingAgentsButtonMarkup(behind: number): string {
  const label = behind
    ? `Update coding agents <span class="ds-count" aria-label="${behind} behind">${behind}</span>`
    : "Coding agents up to date";
  return `<button class="btn" data-variant="ghost" data-agents-open aria-haspopup="dialog" data-focus="agents-open">${label}</button>`;
}

/** The agent versions Paws offers and the ones each runner runs: published on npm at least 48 hours ago, integrity unchanged. */
export function agentCatalogMarkup(
  entries: readonly AgentCatalogEntry[],
  runners: readonly Runner[],
  now: number,
  update: { manages: boolean; busy: boolean; behind: number; notice?: string; settings?: string },
): string {
  const sections = entries
    .map((entry) => {
      const name = AGENT_LABELS[entry.agent] ?? entry.agent;
      const offered = entry.offered
        ? `Offered <span class="mono">${esc(entry.offered)}</span>`
        : '<span class="muted">No version is eligible yet</span>';
      const refused = entry.refused
        .map(
          (item) =>
            `<p class="runner-skill-error" role="note"><b>Refused <span class="mono">${esc(item.version)}</span>.</b> ${esc(item.reason)}</p>`,
        )
        .join("");
      const installed = codingAgentRows(
        listedRunners(runners).flatMap((runner) =>
          (runner.codingAgents ?? [])
            .filter((agent) => agent.agent === entry.agent)
            .map((agent) => ({ ...agent, name: runner.name })),
        ),
        { catalog: entries },
      );
      return `<div class="flex min-w-0 flex-col gap-2" data-agent-catalog="${esc(entry.agent)}"><h3>${esc(name)}</h3><p class="runner-skill-name">${offered}<span class="muted">Checked ${esc(updatedLabel(entry.checkedAt, now))}</span></p>${refused}${installed ? `<ul class="runner-skill-list" role="list" aria-label="${esc(name)} on your runners">${installed}</ul>` : '<p class="muted">No runner reports this agent.</p>'}</div>`;
    })
    .join("");
  const all =
    update.manages && update.behind > 0
      ? `<button class="btn primary" data-agents-update-all data-focus="agents-update-all"${update.busy ? " disabled" : ""}>Update all runners</button>`
      : "";
  const behind = update.behind
    ? `<p>${update.behind === 1 ? "1 coding agent on your runners is" : `${update.behind} coding agents on your runners are`} behind the newest eligible version.</p>`
    : "";
  return `<dialog id="agents-dialog" aria-labelledby="agents-heading"><div class="dialog-body"><div class="between"><h2 id="agents-heading">Coding agent versions</h2><button class="btn" data-agents-close data-focus="agents-close">Close</button></div>${update.notice ?? ""}<p class="muted">Paws offers a version once it has been on npm for 2 days, is not deprecated or a prerelease, and its integrity has not changed.</p>${behind}${all ? `<div class="settings-actions">${all}</div>` : ""}${sections}${update.settings ?? ""}</div></dialog>`;
}

/** The newest eligible version of `agent` when the runner runs an older one and has not asked for it. */
export function codingAgentUpdate(
  entry: RunnerCodingAgent,
  catalog: readonly AgentCatalogEntry[],
): string | null {
  const offered = catalog.find((item) => item.agent === entry.agent)?.offered ?? null;
  if (offered === null || entry.current === null || offered === entry.current) return null;
  if ((compareVersions(offered, entry.current) ?? 1) < 0) return null;
  const pending = entry.pending;
  if (pending && pending.version === offered && pending.status !== "failed") return null;
  return offered;
}

export function listedRunners(runners: readonly Runner[]): Runner[] {
  return runners.filter((runner) => runner.status !== "revoked");
}

/** How many agents across these runners are behind the newest eligible version. */
export function codingAgentsBehind(
  runners: readonly Runner[],
  catalog: readonly AgentCatalogEntry[],
): number {
  return runners
    .filter((runner) => runner.status !== "revoked")
    .flatMap((runner) => runner.codingAgents ?? [])
    .filter((entry) => codingAgentUpdate(entry, catalog) !== null).length;
}

/** Each runner's copy of one coding agent: its version, the newest eligible one, and an update in flight. */
function codingAgentRows(
  agents: readonly (RunnerCodingAgent & { name: string })[],
  view: { catalog: readonly AgentCatalogEntry[] },
): string {
  return agents
    .map((entry) => {
      const name = entry.name;
      const offered = view.catalog.find((item) => item.agent === entry.agent)?.offered ?? null;
      const update = codingAgentUpdate(entry, view.catalog);
      const pending = entry.pending;
      const current = entry.current ?? "not reported";
      let tag: [string, string];
      let detail = "";
      let error = "";
      if (pending?.status === "failed") {
        tag = ["bad", "Install failed"];
        error = `<p class="runner-skill-error" role="note">${esc(pending.error ?? "The runner did not report why.")}</p>`;
      } else if (pending?.status === "waiting") {
        tag = ["running", "Waiting"];
        const sessions = pending.sessions === null ? "sessions" : sessionCount(pending.sessions);
        detail = `Update to ${pending.version} waiting for ${sessions} to end`;
      } else if (pending) {
        tag = ["running", "Installing"];
        detail =
          pending.status === "requested"
            ? `Installing ${pending.version} at the runner's next heartbeat.`
            : `Installing ${pending.version}. Sessions use ${current} until it is in place.`;
      } else if (update) tag = ["warn", "Update available"];
      else tag = ["ok", "Up to date"];
      const newest =
        offered === null || offered === entry.current
          ? ""
          : `<span class="muted">Newest eligible <span class="mono">${esc(offered)}</span></span>`;
      return `<li class="runner-skill" data-coding-agent="${esc(entry.agent)}"><span class="runner-skill-name"><b>${esc(name)}</b><span class="mono">${esc(current)}</span>${newest}</span><span class="runner-state ${tag[0]}">${esc(tag[1])}</span>${detail ? `<p class="muted">${esc(detail)}</p>` : ""}${error}</li>`;
    })
    .join("");
}

type AgentSignIn = { agent: string } & (
  | { state: "signed-in" | "needs-sign-in" }
  | { state: "limit"; resetsAt: number | null }
  | { state: "unavailable"; reason: string }
);
type RunnerListView = {
  now: number;
  serverVersion: string | null;
  latestRunnerVersion?: string | null;
  minimumRunnerVersion?: string | null;
  memberVms?: ReadonlyMap<string, MemberVm>;
  issueVms?: readonly IssueVmRow[] | null;
  /** Monthly prices by runner; left out for people who may not see them. */
  prices?: ReadonlyMap<string, number | null> | null;
  selected?: string | null;
};
type RowTag = [tone: string, text: string, href?: string];

export type VmHost = {
  id: string;
  name: string;
  status: RunnerStatus;
  online: boolean;
  slots: { used: number; total: number };
  vm: { vcpus: number; memoryGb: number; diskGb: number };
  addedBy: string | null;
};

/** One row of the list: a runner, a VM host, or a VM host that is also a listed runner. */
type RunnerLine = {
  id: string;
  name: string;
  status: RunnerStatus;
  runner: Runner | null;
  host: VmHost | null;
  glyph: GlyphName;
  state: RowTag[];
  facts: string[];
  notes: RowTag[];
  capacity: { used: number; total: number; label: string } | null;
  current: string[];
};

function runnerState(runner: Runner, now: number): RowTag[] {
  const drained = runnerDrained(runner);
  const lifecycle: RowTag[] =
    runner.status === "paused"
      ? [["", "Paused"]]
      : runner.status === "draining"
        ? [drained ? ["ok", "Drained"] : ["warn", "Draining"]]
        : [];
  const [tone, text] = availability(runner, now);
  return tone === "ok" && lifecycle.length ? lifecycle : [[tone, text], ...lifecycle];
}

function runnerAgentNames(runner: Runner): string {
  const agents = runner.agents?.length ? runner.agents : (runner.codingAgents ?? []);
  return agents.map((entry) => AGENT_LABELS[entry.agent] ?? entry.agent).join(", ");
}

/** Agents this runner can't use now, with why. */
function runnerAgentNotes(runner: Runner): RowTag[] {
  if (runner.status === "revoked") return [];
  const accounts = routeHref({ view: "settings", page: "agent-accounts" });
  return (runner.agents ?? []).flatMap((entry): RowTag[] => {
    const name = AGENT_LABELS[entry.agent] ?? entry.agent;
    switch (entry.state) {
      case "signed-in":
        return [];
      case "needs-sign-in":
        return [["bad", `${name} needs sign-in`, accounts]];
      case "unavailable":
        return [["warn", `${name} unavailable: ${entry.reason}`, accounts]];
      case "limit":
        return [
          [
            "warn",
            `${name} quota cooldown${entry.resetsAt === null ? " · reset time unknown" : ` until ${new Date(entry.resetsAt).toLocaleString()}`}`,
            accounts,
          ],
        ];
    }
  });
}

function runnerNotes(runner: Runner, view: RunnerListView): RowTag[] {
  if (runner.status === "revoked") return [];
  const minimum = view.minimumRunnerVersion;
  const old =
    minimum &&
    runner.status === "active" &&
    runnerOnline(runner, view.now) &&
    (runner.version === null || (compareVersions(runner.version, minimum) ?? -1) < 0);
  const pinned = runner.pinned ?? 0;
  return [
    ...runnerAgentNotes(runner),
    ...(runner.skills?.some((skill) => skill.state === "failed")
      ? [["bad", "Skill install failed"] as RowTag]
      : []),
    ...(runner.hostWarnings ?? []).map((line): RowTag => ["warn", line]),
    ...(pinned > 0
      ? [["warn", `${pinned} ${pinned === 1 ? "item" : "items"} pinned here`] as RowTag]
      : []),
    ...(old ? [["warn", `Upgrade this runner to ${minimum}`] as RowTag] : []),
  ];
}

function runnerLine(runner: Runner, view: RunnerListView): RunnerLine {
  const slots = runner.status === "revoked" ? undefined : runner.slots;
  return {
    id: runner.id,
    name: runner.name,
    status: runner.status,
    runner,
    host: null,
    glyph: runnerGlyph(runner, view.now),
    state: runnerState(runner, view.now),
    facts: [
      [runner.os?.id, runner.os?.version].filter(Boolean).join(" "),
      runner.ownerName ?? "",
      runnerAgentNames(runner),
      runner.priority ? `Priority ${runner.priority}` : "",
    ].filter(Boolean),
    notes: runnerNotes(runner, view),
    capacity: slots ? { ...slots, label: runnerSlotsLabel(runner.running ?? [], slots) } : null,
    current: (runner.running ?? []).map((session) => session.identifier),
  };
}

function hostState(host: VmHost): [GlyphName, RowTag] {
  if (host.status === "revoked") return ["revoked", ["bad", "Revoked"]];
  if (!host.online) return ["offline", ["bad", "Offline"]];
  if (host.status === "draining") return ["draining", ["warn", "Draining"]];
  if (host.status === "paused") return ["paused", ["", "Paused"]];
  return host.slots.used
    ? ["running", ["running", `Running ${host.slots.used}`]]
    : ["idle", ["ok", "Idle"]];
}

function hostLine(host: VmHost, runner: Runner | undefined, view: RunnerListView): RunnerLine {
  const line = runner && runnerLine(runner, view);
  const [glyph, state] = hostState(host);
  const owner = runner?.ownerName;
  const os = [runner?.os?.id, runner?.os?.version].filter(Boolean).join(" ");
  const facts = (line?.facts ?? []).filter((fact) => fact !== os && fact !== owner);
  const vms = (view.issueVms ?? [])
    .filter((vm) => vm.hostRunnerName === host.name)
    .map((vm) => vm.identifier);
  return {
    id: host.id,
    name: host.name,
    status: host.status,
    runner: runner ?? null,
    host,
    glyph,
    state: [state],
    facts: [os, owner ?? "", "VM host", ...facts].filter(Boolean),
    notes: line?.notes ?? [],
    capacity: { ...host.slots, label: `${host.slots.used} of ${host.slots.total} VMs in use` },
    current: [...new Set([...(line?.current ?? []), ...vms])],
  };
}

function stateMarkup([tone, text]: RowTag): string {
  return `<span class="runner-state${tone ? ` ${tone}` : ""}">${esc(text)}</span>`;
}

function agoLabel(at: number, now: number): string {
  const seconds = Math.floor(Math.max(0, now - at) / 1000);
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 24 * 3600) return `${Math.floor(seconds / 3600)}h`;
  return `${Math.floor(seconds / (24 * 3600))}d`;
}

const BLANK = '<span class="runner-blank">—</span>';

function versionMarkup(runner: Runner | null, view: RunnerListView): string {
  if (!runner?.version) return BLANK;
  const latest = view.latestRunnerVersion ?? view.serverVersion;
  if (!updateAvailable(runner, latest)) return `<span class="mono">${esc(runner.version)}</span>`;
  return `<span class="mono" data-runner-version-behind title="${esc(`Older than the latest release, ${latest}`)}">${esc(runner.version)}</span>`;
}

function priceLabel(monthlyUsd: number): string {
  return `$${Number.isInteger(monthlyUsd) ? monthlyUsd : monthlyUsd.toFixed(2)}/mo`;
}

/** A runner's monthly price and where an admin changes it. */
function priceMarkup(price: number | null): string {
  return `<span>${price === null ? "Not set" : esc(priceLabel(price))}</span><a class="muted" href="${esc(routeHref({ view: "costs" }))}">Set in Costs › Settings</a>`;
}

function noteMarkup([tone, text, href]: RowTag): string {
  const kind = `runner-note${tone === "bad" ? " bad" : ""}`;
  return href
    ? `<a class="${kind}" href="${esc(href)}">${esc(text)}</a>`
    : `<span class="${kind}">${esc(text)}</span>`;
}

function lineMarkup(line: RunnerLine, view: RunnerListView): string {
  const id = esc(line.id);
  const label = line.state.map(([, text]) => text).join(" · ");
  const lead = ["idle", "running"].includes(line.glyph) ? [] : line.state;
  const facts = [...lead.map(stateMarkup), ...line.facts.map(esc)].join(" · ");
  const seenAt = line.runner?.metrics?.reportedAt;
  const seen =
    seenAt === undefined
      ? BLANK
      : `<span title="${esc(new Date(seenAt).toLocaleString())}">${agoLabel(seenAt, view.now)}</span>`;
  const current = line.current.length
    ? line.current
        .map(
          (issue) => `<a href="${esc(routeHref({ view: "issues", id: issue }))}">${esc(issue)}</a>`,
        )
        .join(", ")
    : BLANK;
  const price = view.prices?.get(line.id) ?? null;
  const chosen = view.selected === line.id ? ' data-selected="true" aria-current="true"' : "";
  return `<div class="ds-row runner-row" role="row" data-runner-row="${id}"${line.host ? ` data-vm-host="${id}"` : ""}${chosen}><span role="cell">${glyphMarkup(line.glyph, label)}</span><span class="runner-row-name" role="cell"><a href="${esc(routeHref({ view: "runners", id: line.id }))}" data-focus="open:${id}">${esc(line.name)}</a><span class="runner-facts">${facts}</span>${line.notes.map(noteMarkup).join("")}</span><span role="cell"${line.capacity ? ` title="${esc(line.capacity.label)}"` : ""}>${line.capacity ? `${line.capacity.used}/${line.capacity.total} slots` : BLANK}</span><span class="runner-current" role="cell">${current}</span><span class="runner-seen" role="cell">${seen}</span><span class="runner-version" role="cell">${versionMarkup(line.runner, view)}</span>${view.prices ? `<span class="runner-price" role="cell">${price === null ? BLANK : esc(priceLabel(price))}</span>` : ""}</div>`;
}

export function runnerRowMarkup(runner: Runner, view: RunnerListView): string {
  return lineMarkup(runnerLine(runner, view), view);
}

export function vmHostRowMarkup(
  host: VmHost,
  view: RunnerListView,
  runner?: Runner | undefined,
): string {
  return lineMarkup(hostLine(host, runner, view), view);
}

/** Runners online, slots in use and the monthly price, from the loaded list alone. */
export function runnerTallyMarkup(
  runners: readonly Runner[],
  hosts: readonly VmHost[],
  view: RunnerListView,
): string {
  const lines = [
    ...runners
      .filter((runner) => !hosts.some((host) => host.id === runner.id))
      .map((runner) => runnerLine(runner, view)),
    ...hosts.map((host) => hostLine(host, undefined, view)),
  ];
  if (!lines.length) return "";
  const online = lines.filter(({ runner, host }) =>
    runner ? runnerOnline(runner, view.now) : host!.online,
  ).length;
  const sum = (key: "used" | "total") =>
    lines.reduce((total, line) => total + (line.capacity?.[key] ?? 0), 0);
  const priced = lines.flatMap((line) => view.prices?.get(line.id) ?? []);
  const price = priced.length
    ? ` <span><b>${esc(priceLabel(priced.reduce((total, value) => total + value, 0)))}</b></span>`
    : "";
  return `<span class="runner-tally" role="group" aria-label="Runner summary"><span><b>${online}</b> online</span> <span><b>${sum("used")}</b>/${sum("total")} slots</span>${price}</span>`;
}

function columnHead(prices: boolean): string {
  return `<div class="ds-row ds-column-head" role="row"><span role="columnheader"><span class="sr-only">Status</span></span><span role="columnheader">Runner</span><span role="columnheader">Capacity</span><span class="runner-current" role="columnheader">Current issue</span><span class="runner-seen" role="columnheader">Seen</span><span class="runner-version" role="columnheader">Version</span>${prices ? '<span class="runner-price" role="columnheader">Price</span>' : ""}</div>`;
}

/** A group of the list: its name, how many it holds, the column names and its rows. */
function groupMarkup(
  key: string,
  name: string,
  rows: readonly string[],
  view: { prices: boolean; aside?: string; empty?: string },
): string {
  const body = rows.length
    ? `<div role="table" aria-labelledby="${key}-heading">${columnHead(view.prices)}${rows.join("")}</div>`
    : (view.empty ?? "");
  return `<section aria-labelledby="${key}-heading" data-runners-section="${key}"><h2 class="ds-group" id="${key}-heading">${esc(name)}<span class="ds-count">${rows.length}</span>${view.aside ?? ""}</h2>${body}</section>`;
}

export function yourRunnersMarkup(runners: readonly Runner[], view: RunnerListView): string {
  return groupMarkup(
    "yours",
    "Your runners",
    runners.map((runner) => runnerRowMarkup(runner, view)),
    {
      prices: Boolean(view.prices),
      empty:
        '<p class="runner-line-note" data-runners-empty>You have no runner of your own. Your issues run in issue VMs.</p>',
    },
  );
}

export function vmHostsMarkup(
  hosts: readonly VmHost[],
  view: RunnerListView & { runners?: readonly Runner[]; allowance: number | null },
): string {
  if (!hosts.length && view.allowance === null) return "";
  return groupMarkup(
    "hosts",
    "Workspace VM hosts",
    hosts.map((host) =>
      vmHostRowMarkup(
        host,
        view,
        view.runners?.find((runner) => runner.id === host.id),
      ),
    ),
    {
      prices: Boolean(view.prices),
      aside:
        view.allowance === null
          ? ""
          : `<span class="runner-aside" data-vm-allowance>You can run ${view.allowance} ${view.allowance === 1 ? "issue" : "issues"} at once in issue VMs</span>`,
      empty: '<p class="runner-line-note">No machine hosts issue VMs yet.</p>',
    },
  );
}

/** Other members' runners, for admins, by owner. */
export function membersRunnersMarkup(runners: readonly Runner[], view: RunnerListView): string {
  if (!runners.length) return "";
  const owner = (runner: Runner) => runner.ownerName ?? runner.ownerUserId;
  return groupMarkup(
    "members",
    "Members' runners",
    [...runners]
      .sort((left, right) => owner(left).localeCompare(owner(right)))
      .map((runner) => runnerRowMarkup(runner, view)),
    { prices: Boolean(view.prices) },
  );
}

function hostFacts(metrics: Runner["metrics"], os: string): string[] {
  if (!metrics) return [os || "Not reported yet"];
  const percent = (label: string, value: number | null, high: boolean) =>
    value === null
      ? ""
      : high
        ? `<span class="runner-state warn">${label} ${Math.round(value)}%<span class="sr-only">, high</span></span>`
        : `${label} ${Math.round(value)}%`;
  const used = (total: number | null, free: number | null) =>
    total === null || free === null || total <= 0 ? null : ((total - free) / total) * 100;
  const memory = used(metrics.memoryTotalBytes, metrics.memoryAvailableBytes);
  const disk = used(metrics.diskTotalBytes, metrics.diskFreeBytes);
  const { cpuCount, cpuPercent, load1 } = metrics;
  return [
    esc(os),
    cpuCount ? `${cpuCount} ${cpuCount === 1 ? "core" : "cores"}` : "",
    percent("CPU", cpuPercent, (cpuPercent ?? 0) > 90),
    percent("mem", memory, (memory ?? 0) > 90),
    percent("disk", disk, (disk ?? 0) > 90),
    load1 === null ? "" : `load ${load1.toFixed(2)}`,
  ].filter(Boolean);
}

/** The selected row's side panel: its state, capacity, price, host, agents, issues and controls. */
function lineRailMarkup(
  line: RunnerLine,
  view: RunnerListView & { manages: boolean; pauses: boolean; busy: boolean },
): string {
  const { runner, host } = line;
  const id = esc(line.id);
  const metrics = runner?.metrics ?? null;
  const seen = metrics
    ? `seen ${agoLabel(metrics.reportedAt, view.now)} ago`
    : runner
      ? "never seen"
      : "";
  const status = [...line.state.map(([, text]) => text), seen, runner?.version ?? ""]
    .filter(Boolean)
    .map(esc)
    .join(" · ");
  const lines = (values: readonly string[]) =>
    values.map((value) => `<span>${value}</span>`).join("");
  const fact = (label: string, body: string) =>
    body ? `<div><dt>${label}</dt><dd>${body}</dd></div>` : "";
  const agents = runner
    ? (runner.codingAgents ?? []).map(
        (entry) =>
          `${esc(AGENT_LABELS[entry.agent] ?? entry.agent)} ${esc(entry.current ?? "not reported")}`,
      )
    : [];
  const sessions = runner?.running ?? [];
  const current = [
    ...sessions.map(
      (session) =>
        `<span class="runner-rail-issue"><a class="mono" href="${esc(routeHref({ view: "issues", id: session.identifier }))}" title="${esc(session.title)}">${esc(session.identifier)}</a><span>${session.movable === false ? "wait" : esc(elapsedLabel(view.now - session.startedAt))}</span></span>`,
    ),
    ...line.current
      .filter((issue) => !sessions.some((session) => session.identifier === issue))
      .map(
        (issue) =>
          `<span class="runner-rail-issue"><a class="mono" href="${esc(routeHref({ view: "issues", id: issue }))}">${esc(issue)}</a></span>`,
      ),
  ].join("");
  const size = host
    ? `<span>${host.vm.vcpus} vCPUs · ${host.vm.memoryGb} GB</span><span>${host.vm.diskGb} GB disk</span>${view.manages ? `<a class="muted" href="${esc(routeHref({ view: "workspace", page: "issue-vms" }))}" data-focus="vm-host-size:${id}">Set in Workspace › Issue VMs</a>` : ""}`
    : "";
  const vm = reportedVmSizeMarkup(view.memberVms?.get(line.id));
  const os = [runner?.os?.id, runner?.os?.version].filter(Boolean).join(" ");
  const notes = [
    ...(runner?.unhealthy ? [["bad", `Health check failed: ${runner.unhealthy}`] as RowTag] : []),
    ...line.notes,
  ];
  const controls = controlsMarkup(runner ?? line, view);
  return `<aside class="runner-rail" aria-labelledby="runner-rail-name" data-runner-rail="${id}"><div class="runner-rail-head"><h2 class="mono" id="runner-rail-name">${esc(line.name)}</h2><button class="btn" data-variant="ghost" data-runner-rail-close data-focus="rail-close" aria-label="Close ${esc(line.name)}"><svg viewBox="0 0 14 14" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="m3.5 3.5 7 7m0-7-7 7"/></svg></button></div>${glyphMarkup(line.glyph)}<p class="runner-rail-status">${status}</p>${notes.map(noteMarkup).join("")}<dl>${fact("Capacity", line.capacity ? `${line.capacity.used} of ${line.capacity.total} slots in use` : "")}${view.prices ? fact("Price", priceMarkup(view.prices.get(line.id) ?? null)) : ""}${fact("Each VM", size)}${fact("Added by", host ? esc(host.addedBy ?? "a former member") : "")}${fact("VM", vm)}${runner ? fact("Host", lines(hostFacts(metrics, os))) : ""}${fact("Agents", lines(agents))}${fact("Current", current || (runner ? '<span class="muted">Nothing running</span>' : ""))}</dl>${controls}${runner ? `<a class="runner-rail-open" href="${esc(routeHref({ view: "runners", id: line.id }))}" data-focus="rail-open:${id}">Settings, skills and history</a>` : ""}</aside>`;
}

export function runnerRailMarkup(
  runner: Runner,
  view: RunnerListView & { manages: boolean; pauses: boolean; busy: boolean },
): string {
  return lineRailMarkup(runnerLine(runner, view), view);
}

export function vmHostRailMarkup(
  host: VmHost,
  view: RunnerListView & { manages: boolean; pauses: boolean; busy: boolean },
  runner?: Runner | undefined,
): string {
  return lineRailMarkup(hostLine(host, runner, view), view);
}

const ROW_SHORTCUTS: readonly (readonly [string, string])[] = [
  ["j/k", "move"],
  ["enter", "open"],
  ["p", "pause"],
];

const PURPOSES: Record<string, string> = {
  prepare: "Prepare",
  work: "Work",
  check: "Checks",
  helper: "Helper",
};

export function accountUsageMarkup(entry: Usage): string {
  if (!entry.accountLabel) return "";
  const policy = entry.accountPolicyRevision
    ? ` · order ${esc(entry.accountPolicyRevision.slice(0, 8))}`
    : "";
  const fallback = entry.accountFallback
    ? `<p class="muted">Fell back because ${esc(entry.accountFallback)}</p>`
    : "";
  return `<p class="muted">Account: ${esc(entry.accountLabel)}${policy}</p>${fallback}`;
}

export function runnerHistoryMarkup(usage: Usage[]): string {
  if (!usage.length) return '<p class="muted">This runner has not executed any work yet.</p>';
  const rows = usage
    .map((entry) => {
      const purpose = esc(PURPOSES[entry.purpose] ?? entry.purpose);
      const account = accountUsageMarkup(entry);
      const work = entry.identifier
        ? `${issueLink(entry.identifier, entry.title ?? "")}<p class="muted">${purpose}</p>${account}`
        : `${purpose}${account}`;
      const agent = entry.agent ? (AGENT_LABELS[entry.agent] ?? entry.agent) : "None";
      const outcome =
        entry.outcome === null
          ? '<span class="runner-state running">Running</span>'
          : `<span class="runner-state outcome ${entry.outcome === "success" ? "ok" : entry.outcome === "cancelled" ? "warn" : "bad"}">${esc(entry.outcome[0]!.toUpperCase() + entry.outcome.slice(1).replaceAll("_", " "))}</span>`;
      const duration =
        entry.endedAt === null ? "Running" : durationLabel(entry.endedAt - entry.startedAt);
      return `<tr><td><span title="${esc(new Date(entry.startedAt).toLocaleString())}">${esc(new Date(entry.startedAt).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }))}</span></td><td>${work}</td><td class="hide-phone">${esc(agent)}${entry.resolvedModel ? `<p class="muted">${esc(entry.modelLabel ?? entry.resolvedModel)}</p>` : ""}</td><td class="hide-phone">${esc(duration)}</td><td>${outcome}</td></tr>`;
    })
    .join("");
  return `<table class="runner-history"><thead><tr><th>Started</th><th>Issue</th><th class="hide-phone">Agent</th><th class="hide-phone">Duration</th><th>Outcome</th></tr></thead><tbody>${rows}</tbody></table>`;
}

const SKILL_STATES: Record<RunnerSkill["state"], [string, string]> = {
  up_to_date: ["ok", "Up to date"],
  installing: ["running", "Installing"],
  out_of_date: ["warn", "Out of date"],
  failed: ["bad", "Install failed"],
};

export function runnerSkillsMarkup(skills: readonly RunnerSkill[], runner: string): string {
  if (!skills.length)
    return '<p class="muted">No skills registered. Admins add them in Workspace → Agent instructions.</p>';
  const rows = skills
    .map((skill) => {
      const [tone, state] = SKILL_STATES[skill.state] ?? SKILL_STATES.installing;
      const label = skill.waiting ? "Waiting" : state;
      const pinned = skillVersionLabel(skill.version);
      const has =
        skill.installedVersion === null ? null : skillVersionLabel(skill.installedVersion);
      const detail = skill.waiting
        ? `${waitingLabel(skill.waiting, runner)}.${has && has !== pinned ? ` Has ${has} until they end.` : ""}`
        : skill.state === "out_of_date" && has
          ? `Has ${has}. Paws pins ${pinned}.`
          : skill.state === "installing" && has && has !== pinned
            ? `Has ${has} until no issue is using it.`
            : skill.state === "installing" && skill.reportedAt === null
              ? "Not reported by this runner yet."
              : "";
      const error =
        skill.state === "failed"
          ? `<p class="runner-skill-error" role="note">${esc(skill.error ?? "The runner did not report why.")}</p>`
          : "";
      return `<li class="runner-skill" data-skill-state="${esc(skill.state)}"><span class="runner-skill-name"><b>${esc(skill.name)}</b><span class="mono" title="${esc(skill.version)}">${esc(pinned)}</span></span><span class="runner-state ${tone}">${esc(label)}</span>${detail ? `<p class="muted">${esc(detail)}</p>` : ""}${error}</li>`;
    })
    .join("");
  return `<ul class="runner-skill-list" role="list" aria-label="Installed skills">${rows}</ul>`;
}

export function runnerRuntimesMarkup(runtimes: readonly RunnerRuntime[]): string {
  if (!runtimes.length)
    return '<p class="muted">No runtimes installed yet. The runner installs a repository\'s mise runtimes when an item starts.</p>';
  const rows = runtimes
    .map((runtime) => {
      const failed = runtime.status === "failed";
      const error = failed
        ? `<p class="runner-skill-error" role="note">${esc(runtime.error ?? "The runner did not report why.")}</p>`
        : "";
      return `<li class="runner-skill" data-runtime-status="${failed ? "failed" : "installed"}"><span class="runner-skill-name"><b>${esc(runtime.tool)}</b><span class="mono">${esc(runtime.version)}</span></span><span class="runner-state ${failed ? "bad" : "ok"}">${failed ? "Install failed" : "Installed"}</span>${error}</li>`;
    })
    .join("");
  return `<ul class="runner-skill-list" role="list" aria-label="Installed runtimes">${rows}</ul>`;
}

const PHASES: Record<RunningSession["phase"], [ItemState, string]> = {
  working: ["running", "Working"],
  closeout: ["verifying", "Closeout"],
  fixing: ["running", "Fixing"],
  merging: ["merge_queue", "Merging"],
};

function issueLink(identifier: string, title: string): string {
  return `<a class="work-title" href="${esc(routeHref({ view: "issues", id: identifier }))}"><span class="lin-id">${esc(identifier)}</span> ${esc(title)}</a>`;
}

function elapsedLabel(ms: number): string {
  const minutes = Math.floor(Math.max(0, ms) / 60_000);
  if (minutes < 1) return "under a minute";
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h${minutes % 60 ? ` ${minutes % 60}m` : ""}`;
}

/** How a session's move stands, and Move to another runner for admins. */
function sessionMoveMarkup(
  session: RunningSession,
  move: { runnerId: string; busy: boolean } | undefined,
): string {
  const runId = esc(session.runId);
  const status = session.move?.status;
  const note =
    status === "moving" || status === "waiting"
      ? `<p class="slot-note" role="status"><b>Moving to another runner</b>${status === "waiting" && session.move?.reason ? ` · ${esc(session.move.reason)}` : ""}</p>`
      : status === "stayed"
        ? `<p class="runner-skill-error" role="note">Not moved. ${esc(session.move?.reason ?? "The runner kept the session.")}</p>`
        : "";
  const button =
    move && session.movable && status !== "moving" && status !== "waiting"
      ? `<button class="btn" data-session-move="${runId}" data-runner="${esc(move.runnerId)}" data-focus="move:${runId}"${move.busy ? " disabled" : ""}>Move to another runner</button>`
      : "";
  return note || button ? `<div class="slot-move">${note}${button}</div>` : "";
}

/**
 * One row per busy slot with the session it holds, then one row for the free slots. With
 * `move`, a running session's row offers Move to another runner.
 */
export function runnerRunningMarkup(
  sessions: readonly RunningSession[],
  now: number,
  slots?: { used: number; total: number },
  move?: { runnerId: string; busy: boolean },
): string {
  const total = Math.max(slots?.total ?? 0, sessions.length);
  const free = total - Math.max(slots?.used ?? 0, sessions.length);
  if (!sessions.length && !slots?.used && free <= 0) return '<p class="muted">Nothing running</p>';
  const rows = sessions
    .map((session) => {
      if (session.movable === false)
        return `<li class="slot-row" data-waiting-run="${esc(session.runId)}">${detailGlyph("queued")}${issueLink(session.identifier, session.title)}<span class="slot-facts">Waiting for this runner</span>${sessionMoveMarkup(session, move)}</li>`;
      const [glyph, phase] = PHASES[session.phase] ?? PHASES.working;
      return `<li class="slot-row" data-running-run="${esc(session.runId)}">${detailGlyph(glyph)}${issueLink(session.identifier, session.title)}<span class="slot-facts"><span>${phase}</span><span class="muted" title="Started ${esc(new Date(session.startedAt).toLocaleString())}">${esc(elapsedLabel(now - session.startedAt))}</span></span>${sessionMoveMarkup(session, move)}</li>`;
    })
    .join("");
  const other = Math.max(0, (slots?.used ?? 0) - sessions.length);
  const busy = other
    ? `<li class="slot-row">${glyphMarkup("running")}<span class="muted">${other} ${sessions.length ? "more " : ""}${other === 1 ? "slot" : "slots"} busy</span></li>`
    : "";
  const idle =
    free > 0
      ? `<li class="slot-row">${glyphMarkup("idle")}<span class="muted">${free === total ? "Nothing running · " : ""}${free} ${free === 1 ? "slot" : "slots"} free</span></li>`
      : "";
  return `<ul class="slot-list" role="list" aria-label="Running issues">${rows}${busy}${idle}</ul>`;
}

export function runnerSlotsLabel(
  sessions: readonly RunningSession[],
  slots: { used: number; total: number },
): string {
  const waiting = sessions.filter((session) => session.movable === false).length;
  if (!waiting) return `${slots.used} of ${slots.total} slots in use`;
  const running = Math.max(0, slots.used - waiting);
  return `${running} running · ${waiting} waiting for this runner · ${slots.total} ${slots.total === 1 ? "slot" : "slots"}`;
}

/** A draining runner nothing runs on any more, not even a check or helper: safe to remove. */
export function runnerDrained(
  runner: Pick<Runner, "status" | "running" | "slots" | "idle">,
): boolean {
  return (
    runner.status === "draining" &&
    runner.idle !== false &&
    !runner.running?.length &&
    (runner.slots?.used ?? 0) === 0
  );
}

function sessionCount(count: number): string {
  return `${count} ${count === 1 ? "session" : "sessions"}`;
}

/**
 * How a draining runner's work is moving off it: Drained once nothing runs there, otherwise
 * how many sessions move and wait, with Move running work for admins.
 */
export function runnerDrainMarkup(
  runner: Pick<Runner, "id" | "status" | "running" | "slots" | "idle">,
  state: { manages: boolean; busy: boolean },
): string {
  if (runner.status !== "draining") return "";
  if (runnerDrained(runner))
    return '<div class="runner-drain"><div class="runner-drain-state" role="status"><span class="runner-state ok">Drained</span><p>Nothing runs here any more. It is safe to remove this runner.</p></div></div>';
  const sessions = runner.running ?? [];
  const moving = sessions.filter((session) => session.move?.status === "moving").length;
  const waiting = sessions.filter((session) => session.move?.status === "waiting").length;
  const running = Math.max(sessions.length, runner.slots?.used ?? 0);
  const notes = [
    moving ? `<p><b>Moving ${sessionCount(moving)}</b></p>` : "",
    waiting
      ? `<p><b>${sessionCount(waiting)} waiting for another runner</b>. Each row says why.</p>`
      : "",
    moving || waiting
      ? ""
      : running
        ? `<p>${sessionCount(running)} still ${running === 1 ? "runs" : "run"} here. Move them, or wait for them to finish.</p>`
        : "<p>Finishing its last commands. It shows Drained once they end.</p>",
  ].join("");
  const movable = sessions.some(
    (session) =>
      session.movable && session.move?.status !== "moving" && session.move?.status !== "waiting",
  );
  const id = esc(runner.id);
  const button =
    state.manages && movable
      ? `<button class="btn" data-runner-move-all="${id}" data-focus="move-all:${id}"${state.busy ? " disabled" : ""}>Move running work</button>`
      : "";
  return `<div class="runner-drain"><div class="runner-drain-state" role="status">${notes}</div>${button}</div>`;
}

/** Processes that outlived their run, busiest first, so someone can stop them. */
export function runnerStrayMarkup(strays: readonly StrayProcess[]): string {
  const rows = strays
    .map((stray) => {
      const busy = stray.cpuPercent >= 50;
      const cpu = `${Math.round(stray.cpuPercent)}% CPU`;
      return `<li class="slot-row" data-stray-pid="${stray.pid}">${glyphMarkup("running")}<span class="work-title"><span class="lin-id">${esc(stray.name)}</span> PID ${stray.pid}</span><span class="slot-facts">${busy ? `<span class="gauge-value high">${esc(cpu)}<span class="sr-only">, high</span></span>` : `<span class="gauge-value">${esc(cpu)}</span>`}<span class="muted">Running ${esc(elapsedLabel(stray.ageSeconds * 1000))}</span></span></li>`;
    })
    .join("");
  return `<p class="muted">Still running as the runner user after their work ended.</p><ul class="slot-list" role="list" aria-label="Stray processes">${rows}</ul>`;
}

/** Drain and Revoke access, for admins. */
export function runnerActionsMarkup(
  runner: { id: string; status: RunnerStatus },
  state: { manages: boolean; busy: boolean },
  copy = "",
): string {
  if (!state.manages || runner.status === "revoked") return copy;
  const disabled = state.busy ? " disabled" : "";
  const id = esc(runner.id);
  const drain =
    runner.status !== "draining"
      ? `<button class="btn" data-runner-status="draining" data-runner="${id}" data-focus="status:${id}:draining"${disabled}>Drain</button>`
      : "";
  return `${drain}${copy}<details data-details="revoke:${id}"><summary data-focus="revoke:${id}">Revoke access</summary><p>Disconnect this runner and stop accepting its work.</p><button class="btn destructive" data-runner-status="revoked" data-runner="${id}" data-focus="status:${id}:revoked"${disabled}>Revoke runner</button></details>`;
}

function copyMarkup(runnerId: string): string {
  const id = esc(runnerId);
  return `<button class="btn" data-variant="ghost" data-runner-copy="${id}" data-focus="copy:${id}" title="${id}" aria-label="Copy runner ID ${id}">Copy ID</button>`;
}

/** Everything a person may do to a runner: pause, drain, copy its ID and revoke it. */
function controlsMarkup(
  runner: Pick<Runner, "id" | "status" | "hasRunWork">,
  state: { manages: boolean; pauses: boolean; busy: boolean },
): string {
  return `<div class="row runner-actions">${pauseMarkup(runner, { manages: state.pauses, busy: state.busy })}${runnerActionsMarkup(runner, state, copyMarkup(runner.id))}</div>`;
}

function firstActivation(runner: Pick<Runner, "status" | "hasRunWork">): boolean {
  return runner.status === "paused" && runner.hasRunWork === false;
}

function pauseMarkup(
  runner: Pick<Runner, "id" | "status" | "hasRunWork">,
  state: { manages: boolean; busy: boolean },
): string {
  if (!state.manages || runner.status === "revoked") return "";
  const id = esc(runner.id);
  const [next, label] =
    runner.status === "active"
      ? ["paused", "Pause"]
      : ["active", firstActivation(runner) ? "Turn on" : "Resume"];
  return `<button class="btn" data-runner-status="${next}" data-runner="${id}" data-focus="status:${id}:toggle"${state.busy ? " disabled" : ""}>${label}</button>`;
}

/** The concurrency field for admins, or the values for everyone else. */
export function runnerConcurrencyMarkup(
  runner: Runner,
  state: { manages: boolean; busy: boolean; draft?: string },
): string {
  if (runner.status === "revoked") return "";
  if (runner.isolation === "issue_vm") return "1 slot · issue VM";
  const concurrency = runner.concurrency;
  if (!concurrency) return "";
  const { desired, applied, ceiling } = concurrency;
  const value = Math.min(desired ?? applied, ceiling ?? 16);
  const id = esc(runner.id);
  const reported =
    ceiling === null
      ? "Set in the runner config. Update the runner to change it here."
      : `Runner limit ${ceiling}. Runner applied ${applied}.`;
  if (!state.manages || ceiling === null)
    return `${esc(String(value))} <span class="muted">${esc(reported)}</span>`;
  const disabled = state.busy ? " disabled" : "";
  return `<form class="row" data-runner-concurrency="${id}"><input class="concurrency-input" name="concurrency" inputmode="numeric" pattern="[0-9]*" maxlength="2" size="3" required aria-label="Slots, from 1 to ${ceiling}" value="${esc(state.draft ?? String(value))}" data-focus="concurrency:${id}"${disabled}><button class="btn" type="submit" data-focus="concurrency:${id}:save"${disabled}>Save</button><span class="muted">${esc(reported)}</span></form>`;
}

export function runnerFixSlotsMarkup(
  runner: Runner,
  policy: HostPolicy | null,
  state: { edits: boolean; busy: boolean; draft?: string },
): string {
  if (policy === null || runner.status === "revoked") return "";
  const value = String(policy.fixSlots ?? 1);
  const most = runner.slots?.total;
  const help =
    '<p class="muted">Held back only while a pull request sent back from the merge queue waits for a slot. 0 turns it off.</p>';
  if (!state.edits) return `${esc(value)}${help}`;
  const id = esc(runner.id);
  const disabled = state.busy ? " disabled" : "";
  return `<form class="row" data-runner-fix-slots="${id}"><input class="concurrency-input" name="fixSlots" inputmode="numeric" pattern="[0-9]*" maxlength="2" size="3" required aria-label="Slots kept for merge-queue fixes${most === undefined ? "" : `, from 0 to ${most}`}" value="${esc(state.draft ?? value)}" data-focus="fix-slots:${id}"${disabled}><button class="btn" type="submit" data-focus="fix-slots:${id}:save"${disabled}>Save</button></form>${help}`;
}

export function runnerPriorityMarkup(
  runner: Runner,
  state: { manages: boolean; busy: boolean; draft?: string; error?: string },
): string {
  if (runner.status === "revoked") return "";
  const value = String(runner.priority ?? 0);
  if (!state.manages) return runner.priority ? `Priority ${esc(value)}` : "";
  const id = esc(runner.id);
  const disabled = state.busy ? " disabled" : "";
  const error = state.error ? `<p role="alert" class="err">${esc(state.error)}</p>` : "";
  return `<form class="row" data-runner-priority="${id}"><input class="concurrency-input" name="priority" inputmode="numeric" pattern="[0-9]*" maxlength="3" size="3" required aria-label="Priority, from 0 to 100" value="${esc(state.draft ?? value)}" data-focus="priority:${id}"${disabled}><button class="btn" type="submit" data-focus="priority:${id}:save"${disabled}>Save</button></form>${error}<p class="muted">Higher runs first when several runners have a free slot. 0 to 100; default 0.</p>`;
}

export function runnerTestLaneMarkup(
  runner: Runner,
  policy: HostPolicy | null,
  state: { manages: boolean; busy: boolean },
): string {
  const lane = policy?.testLane;
  if (!lane || runner.status === "revoked") return "";
  const n = (value: number) => String(Math.round(value * 10) / 10);
  const { capacity } = lane;
  const usage = `<p>test lane: ${n(lane.cpus)} of ${n(capacity.cpus)} CPUs, ${n(lane.memoryGb)} of ${n(capacity.memoryGb)} GB in use</p>`;
  if (!state.manages) return usage;
  const id = esc(runner.id);
  const disabled = state.busy ? " disabled" : "";
  const field = (name: keyof TestCapacity, label: string) =>
    `<input class="concurrency-input" name="${name}" inputmode="decimal" size="4" aria-label="${label}" placeholder="${n(capacity[name])}" value="${capacity.override ? n(capacity.override[name]) : ""}" data-focus="test-capacity:${name}:${id}"${disabled}>`;
  return `${usage}<form class="row" data-runner-test-capacity="${id}">${field("cpus", "Test capacity CPUs")}<span>CPUs</span>${field("memoryGb", "Test capacity memory in GB")}<span>GB</span><button class="btn" type="submit" data-focus="test-capacity:${id}:save"${disabled}>Save</button></form><p class="muted">Leave both blank to use the runner's cores and memory less 2 CPUs and 4 GB kept for agent turns.</p>`;
}

export function runnerRepositoriesMarkup(
  runner: Runner,
  state: {
    manages: boolean;
    busy: boolean;
    workspace: readonly string[];
    draft?: readonly string[] | null;
  },
): string {
  const lists = runner.repositories;
  if (!lists || runner.status === "revoked") return "";
  const names = (list: readonly string[]) => (list.length ? list.join(", ") : "none");
  const shown = `<p>Repositories: ${esc(lists.admin === null ? "All repositories" : names(lists.admin))}</p>${
    lists.host === null
      ? ""
      : `<p class="muted">Host config limits it to: ${esc(names(lists.host))}</p>`
  }`;
  if (!state.manages) return shown;
  const chosen = state.draft === undefined ? lists.admin : state.draft;
  const picked = new Set((chosen ?? []).map((name) => name.toLowerCase()));
  const options = new Map<string, string>();
  for (const name of [...state.workspace, ...(lists.admin ?? [])])
    if (!options.has(name.toLowerCase())) options.set(name.toLowerCase(), name);
  const id = esc(runner.id);
  const disabled = state.busy ? " disabled" : "";
  const boxes = [...options.values()]
    .sort((left, right) => left.localeCompare(right))
    .map(
      (name) =>
        `<label class="runner-consent"><input type="checkbox" name="repository" value="${esc(name)}" data-focus="repositories:${id}:${esc(name)}"${picked.has(name.toLowerCase()) ? " checked" : ""}${chosen === null || state.busy ? " disabled" : ""}><span>${esc(name)}</span></label>`,
    )
    .join("");
  return `${shown}<form data-runner-repositories="${id}"><label class="runner-consent"><input type="checkbox" name="all" data-focus="repositories:${id}:all"${chosen === null ? " checked" : ""}${disabled}><span>All repositories</span></label>${boxes}<div class="row"><button class="btn" type="submit" data-focus="repositories:${id}:save"${disabled}>Save</button></div></form>`;
}

/** "5 s ago", "3 min ago", "2 h ago", or the date for older values. */
export function updatedLabel(at: number, now: number): string {
  const seconds = Math.floor(Math.max(0, now - at) / 1000);
  if (seconds < 60) return `${seconds} s ago`;
  if (seconds < 60 * 60) return `${Math.floor(seconds / 60)} min ago`;
  if (seconds < 24 * 60 * 60) return `${Math.floor(seconds / 3600)} h ago`;
  return new Date(at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
}

type Gauge = { label: string; value: string; detail?: string; fill?: number; high: boolean };

function gaugeMarkup(gauge: Gauge): string {
  const level = gauge.high ? "high" : "normal";
  const bar =
    gauge.fill === undefined
      ? ""
      : `<progress${gauge.high ? ' class="high"' : ""} max="100" value="${Math.round(Math.min(100, Math.max(0, gauge.fill)))}" aria-hidden="true"></progress>`;
  const value = gauge.high
    ? `<span class="gauge-value high">${esc(gauge.value)}<span class="sr-only">, high</span></span>`
    : `<span class="gauge-value">${esc(gauge.value)}</span>`;
  return `<div class="runner-gauge" data-gauge="${esc(gauge.label.toLowerCase())}" data-level="${level}"><dt>${esc(gauge.label)}</dt><dd>${value}</dd><dd class="gauge-bar">${bar}</dd>${gauge.detail ? `<dd class="muted">${esc(gauge.detail)}</dd>` : ""}</div>`;
}

/** CPU, memory, disk and load from the latest heartbeat only, as bars that turn orange when high. */
export function runnerMetricsMarkup(metrics: Runner["metrics"], now: number): string {
  if (!metrics)
    return '<section class="runner-host" aria-label="Runner metrics"><p class="muted">This runner has not reported runner metrics yet.</p></section>';
  const stale = now - metrics.reportedAt > RUNNER_STALE_MS;
  const missing = (label: string): Gauge => ({ label, value: "Not reported", high: false });
  const share = (label: string, total: number | null, free: number | null, detail: string) => {
    if (total === null || free === null || total <= 0) return missing(label);
    const used = Math.min(100, Math.max(0, ((total - free) / total) * 100));
    return { label, value: `${Math.round(used)}%`, detail, fill: used, high: used > 90 };
  };
  const { cpuPercent, cpuCount, load1, load5, load15 } = metrics;
  const gauges: Gauge[] = [
    cpuPercent === null
      ? missing("CPU")
      : {
          label: "CPU",
          value: `${Math.round(cpuPercent)}%`,
          fill: cpuPercent,
          high: cpuPercent > 90,
        },
    share(
      "Memory",
      metrics.memoryTotalBytes,
      metrics.memoryAvailableBytes,
      metrics.memoryTotalBytes !== null && metrics.memoryAvailableBytes !== null
        ? `${bytes(metrics.memoryTotalBytes - metrics.memoryAvailableBytes)} of ${bytes(metrics.memoryTotalBytes)}`
        : "",
    ),
    share(
      "Disk",
      metrics.diskTotalBytes,
      metrics.diskFreeBytes,
      metrics.diskTotalBytes !== null && metrics.diskFreeBytes !== null
        ? `${bytes(metrics.diskFreeBytes)} free of ${bytes(metrics.diskTotalBytes)}`
        : "",
    ),
    load1 === null
      ? missing("Load")
      : cpuCount
        ? {
            label: "Load",
            value: load1.toFixed(2),
            detail: `${cpuCount} ${cpuCount === 1 ? "core" : "cores"}`,
            fill: (load1 / cpuCount) * 100,
            high: load1 > cpuCount,
          }
        : {
            label: "Load",
            value: load1.toFixed(2),
            detail: [
              load5 === null ? "" : `5 min ${load5.toFixed(2)}`,
              load15 === null ? "" : `15 min ${load15.toFixed(2)}`,
            ]
              .filter(Boolean)
              .join(" · "),
            high: false,
          },
  ];
  return `<section class="runner-host" aria-label="Runner metrics"${stale ? ' data-stale=""' : ""}><dl class="runner-gauges${stale ? " stale" : ""}">${gauges.map(gaugeMarkup).join("")}</dl></section>`;
}

export function runnerAgentsMarkup(
  runner: Pick<Runner, "name" | "codingAgents">,
  catalog: readonly AgentCatalogEntry[],
): string {
  const rows = codingAgentRows(
    (runner.codingAgents ?? []).map((entry) => ({
      ...entry,
      name: AGENT_LABELS[entry.agent] ?? entry.agent,
    })),
    { catalog },
  );
  return rows
    ? `<ul class="runner-skill-list" role="list" aria-label="Agents on ${esc(runner.name)}">${rows}</ul>`
    : '<p class="muted">This runner does not report its coding agents. Update the runner package to list them here.</p>';
}

function ownerAccounts(runner: Pick<Runner, "ownerName">): string {
  return runner.ownerName ? `${runner.ownerName}’s` : "its owner’s";
}

function accountsLink(text: string): string {
  return `<a href="${esc(routeHref({ view: "settings", page: "agent-accounts" }))}" data-runner-accounts>${text}</a>`;
}

function agentAccountsAside(runner: Runner, owns: boolean): string {
  return owns
    ? accountsLink("Your agent accounts")
    : `<span class="muted">Uses ${esc(ownerAccounts(runner))} agent accounts</span>`;
}

function activationMarkup(runner: Runner, owns: boolean): string {
  if (!firstActivation(runner)) return "";
  return owns
    ? `<p>Add ${accountsLink("your agent accounts")}, then turn it on.</p>`
    : `<p>Turn it on once ${esc(runner.ownerName ?? "its owner")} has added agent accounts.</p>`;
}

function statusLine(runner: Runner, view: RunnerListView): string {
  const [tone, state] = availability(runner, view.now);
  const stale =
    runner.metrics !== null &&
    runnerOnline(runner, view.now) &&
    view.now - runner.metrics.reportedAt > RUNNER_STALE_MS;
  const notes = [
    runner.status === "paused"
      ? "Paused"
      : runnerDrained(runner)
        ? "Drained"
        : runner.status === "draining"
          ? "Draining"
          : "",
    stale ? "Stale" : "",
    updateAvailable(runner, view.serverVersion) ? "Update available" : "",
    runner.unhealthy && runnerOnline(runner, view.now)
      ? `Health check failed: ${runner.unhealthy}`
      : "",
  ].filter(Boolean);
  return `<p class="runner-status">${glyphMarkup(runnerGlyph(runner, view.now))}<span class="runner-state ${tone}">${esc(state)}</span>${notes.map((note) => `<span>${esc(note)}</span>`).join("")}</p>`;
}

function runtimeCountLabel(runtimes: readonly RunnerRuntime[]): string {
  const failed = runtimes.filter((runtime) => runtime.status === "failed").length;
  const installed = runtimes.length - failed;
  return [`${installed} installed`, failed ? `${failed} failed` : ""].filter(Boolean).join(", ");
}

type RunnerPackages = {
  runnerId: string;
  requested: { name: string; repositories: string[] }[];
  states: {
    name: string;
    state: "installed" | "failed";
    version: string | null;
    error: string | null;
  }[];
  errors: { repository: string; error: string }[];
};

type RunnerPackageListing = RunnerPackages | { runnerId: string; error: string };

function runnerPackagesPath(runnerId: string): string {
  return `/api/settings/runner-packages?runner=${encodeURIComponent(runnerId)}`;
}

function runnerPackagesMarkup(list: RunnerPackageListing): string {
  if ("error" in list) return `<p role="status">${esc(list.error)}</p>`;
  const states = new Map(list.states.map((state) => [state.name, state]));
  const rows = list.requested
    .map(({ name, repositories }) => {
      const state = states.get(name);
      const status =
        state?.state === "installed"
          ? state.version
            ? `Installed ${state.version}`
            : "Installed"
          : state?.state === "failed"
            ? state.error
              ? `Failed: ${state.error}`
              : "Failed"
            : "Waiting";
      return `<li class="runner-skill"><span class="runner-skill-name"><b>${esc(name)}</b><span class="muted">${esc(repositories.join(", "))}</span></span><span class="runner-state${state?.state === "failed" ? " bad" : ""}">${esc(status)}</span></li>`;
    })
    .join("");
  const errors = list.errors
    .map(
      ({ repository, error }) =>
        `<p class="muted wrap-anywhere">${esc(repository)} · ${esc(error)}</p>`,
    )
    .join("");
  return `<p class="muted">Installed from <code>vm.packages</code> in <code>.agents/paws.yaml</code> of the repositories this runner worked on in the last 30 days.</p>
    ${rows ? `<ul class="runner-skill-list" role="list" aria-label="Packages">${rows}</ul>` : '<p class="muted">No repository asks for packages.</p>'}
    ${errors}`;
}

export function runnerDetailMarkup(
  runner: Runner,
  view: {
    now: number;
    serverVersion: string | null;
    policy: HostPolicy | null;
    userId: string | null;
    role: string | null;
    busy: boolean;
    open?: ReadonlySet<string>;
    concurrencyDraft?: string;
    fixSlotsDraft?: string;
    priorityDraft?: string;
    priorityError?: string;
    repositoryDraft?: readonly string[] | null;
    workspaceRepositories?: readonly string[];
    catalog?: readonly AgentCatalogEntry[];
    packages?: RunnerPackageListing | null;
    price?: number | null;
  },
): string {
  const id = esc(runner.id);
  const metrics = runner.metrics;
  const revoked = runner.status === "revoked";
  const manages = view.role === "admin";
  const os = [runner.os?.id, runner.os?.version].filter(Boolean).join(" ");
  const meta = [
    runner.version ? `Runner ${runner.version}` : "Version not reported",
    os || "OS not reported",
    metrics ? `Seen ${updatedLabel(metrics.reportedAt, view.now)}` : "Never seen",
    runner.priority ? `Priority ${runner.priority}` : "",
    runner.agentUser
      ? `Agents run as: ${runner.agentUser === "paws-agent" ? "paws-agent" : "paws-runner"}`
      : "",
  ]
    .filter(Boolean)
    .map((part) => `<span>${esc(part)}</span>`)
    .join("");
  const owns =
    view.policy !== null &&
    view.userId === view.policy.ownerUserId &&
    view.role !== null &&
    !revoked;
  const accountOwner = view.userId !== null && runner.ownerUserId === view.userId;
  const slots = runner.slots;
  const capacity = slots
    ? `<span class="gauge-value${slots.total > 0 && slots.used >= slots.total ? " high" : ""}">${esc(runnerSlotsLabel(runner.running ?? [], slots))}</span>`
    : "";
  const controls = controlsMarkup(runner, {
    manages,
    pauses: manages || owns,
    busy: view.busy,
  });
  const head = `<div class="runner-head"><div class="runner-title"><h2 id="runner-${id}-name">${esc(runner.name)}</h2>${statusLine(runner, view)}<p class="runner-meta" title="${esc(metrics ? new Date(metrics.reportedAt).toLocaleString() : "")}">${meta}</p></div>${controls}</div>`;
  const block = (key: string, title: string, aside: string, body: string) =>
    `<section class="runner-block" aria-labelledby="runner-${id}-${key}"><div class="runner-block-head"><h3 id="runner-${id}-${key}">${title}</h3>${aside}</div>${body}</section>`;
  const hostWarnings = revoked
    ? ""
    : (runner.hostWarnings ?? [])
        .map((line) => `<p class="runner-note" data-runner-host-warning>${esc(line)}</p>`)
        .join("");
  const skills =
    revoked || runner.skills === undefined
      ? ""
      : block(
          "skills",
          "Skills",
          runner.skills.length
            ? `<span class="muted">${runner.skills.filter((skill) => skill.state === "up_to_date").length} of ${runner.skills.length} up to date</span>`
            : "",
          runnerSkillsMarkup(runner.skills, runner.name),
        );
  const runtimes =
    revoked || runner.runtimes === undefined
      ? ""
      : block(
          "runtimes",
          "Runtimes",
          runner.runtimes.length
            ? `<span class="muted">${runtimeCountLabel(runner.runtimes)}</span>`
            : "",
          runnerRuntimesMarkup(runner.runtimes),
        );
  const packages = manages && !revoked && view.packages ? runnerPackagesMarkup(view.packages) : "";
  const card = `<section class="runner-detail-body" data-runner-card="${id}" aria-labelledby="runner-${id}-name">${head}${hostWarnings}${activationMarkup(runner, accountOwner)}${
    revoked
      ? ""
      : block(
          "slots",
          "Running issues",
          capacity,
          runnerDrainMarkup(runner, { manages, busy: view.busy }) +
            runnerRunningMarkup(
              runner.running ?? [],
              view.now,
              slots,
              manages ? { runnerId: runner.id, busy: view.busy } : undefined,
            ),
        )
  }${
    revoked
      ? ""
      : block(
          "agents",
          "Agents",
          agentAccountsAside(runner, accountOwner),
          runnerAgentsMarkup(runner, view.catalog ?? []),
        )
  }${skills}${runtimes}${packages ? block("packages", "Packages", "", packages) : ""}${block("host", "Runner", "", runnerMetricsMarkup(metrics, view.now))}${
    metrics?.strayProcesses?.length
      ? block("strays", "Stray processes", "", runnerStrayMarkup(metrics.strayProcesses))
      : ""
  }</section>`;
  const concurrency = runnerConcurrencyMarkup(runner, {
    manages,
    busy: view.busy,
    ...(view.concurrencyDraft === undefined ? {} : { draft: view.concurrencyDraft }),
  });
  const fixSlots = runnerFixSlotsMarkup(runner, view.policy, {
    edits: owns || manages,
    busy: view.busy,
    ...(view.fixSlotsDraft === undefined ? {} : { draft: view.fixSlotsDraft }),
  });
  const priority = runnerPriorityMarkup(runner, {
    manages,
    busy: view.busy,
    ...(view.priorityDraft === undefined ? {} : { draft: view.priorityDraft }),
    ...(view.priorityError === undefined ? {} : { error: view.priorityError }),
  });
  const testLane = runnerTestLaneMarkup(runner, view.policy, { manages, busy: view.busy });
  const repositories = runnerRepositoriesMarkup(runner, {
    manages,
    busy: view.busy,
    workspace: view.workspaceRepositories ?? [],
    ...(view.repositoryDraft === undefined ? {} : { draft: view.repositoryDraft }),
  });
  const settings = [
    concurrency ? `<div class="ds-setting"><h3>Slots</h3><div>${concurrency}</div></div>` : "",
    fixSlots
      ? `<div class="ds-setting"><h3>Slots kept for merge-queue fixes</h3><div>${fixSlots}</div></div>`
      : "",
    priority ? `<div class="ds-setting"><h3>Priority</h3><div>${priority}</div></div>` : "",
    testLane ? `<div class="ds-setting"><h3>Test capacity</h3><div>${testLane}</div></div>` : "",
    repositories
      ? `<div class="ds-setting"><h3>Repositories</h3><div>${repositories}</div></div>`
      : "",
    view.price === undefined
      ? ""
      : `<div class="ds-setting"><h3>Price</h3><div>${priceMarkup(view.price)}</div></div>`,
  ].join("");
  return `${card}${settings ? block("settings", "Settings", "", settings) : ""}`;
}

export function createRunners() {
  let root: HTMLElement | null = null;
  let selected: string | null = null;
  let loaded = false;
  let runners: Runner[] = [];
  let serverVersion: string | null = null;
  let latestRunnerVersion: string | null = null;
  let minimumRunnerVersion: string | null = null;
  let agentCatalog: AgentCatalogEntry[] = [];
  let policies = new Map<string, HostPolicy>();
  let session: Session | null = null;
  let packageListing: RunnerPackageListing | null = null;
  let setupRequired = false;
  let workspaceReady = false;
  let usage: Usage[] = [];
  let usageRunner: string | null = null;
  let addingHost = false;
  let showingAgents = false;
  let hostName = "";
  let dockerAccess = true;
  let enrollment: HostEnrollment | null = null;
  let addChoice: AddChoice = "personal";
  let members: WorkspaceMember[] = [];
  let memberChoice = "";
  const vmHostSize: Record<(typeof VM_HOST_FIELDS)[number][0], string> = {
    vmVcpus: "2",
    vmMemoryGb: "4",
    vmDiskGb: "30",
  };
  let memberVm: MemberVmState = { available: false };
  let vmHosts: VmHost[] = [];
  let issueVms: IssueVmRow[] | null = null;
  let issueVmsNeedSetup = false;
  let allowance: number | null = null;
  let pools: PoolList = { state: "loading" };
  let poolChoice = "";
  let adoptDenied: string | null = null;
  let confirmingDelete: string | null = null;
  let busy = false;
  let feedback = "";
  let error = "";
  let stale = "";
  let generation = 0;
  let connection = "";
  let available = false;
  let painted = "";
  let pendingFocus: string | null = null;
  const concurrencyDrafts = new Map<string, string>();
  const fixSlotsDrafts = new Map<string, string>();
  const priorityDrafts = new Map<string, string>();
  const priorityErrors = new Map<string, string>();
  const repositoryDrafts = new Map<string, string[] | null>();
  let workspaceRepositories: string[] = [];
  let agentUpdates: AgentUpdateSettings | null = null;
  let agentUpdateDraft: AgentUpdateDraft | null = null;
  let stopPolling: (() => void) | null = null;
  let prices: ReadonlyMap<string, number | null> | null = null;
  let highlighted: string | null = null;
  let railOpen = false;

  function manages() {
    return session !== null && session.role === "admin";
  }
  function reset() {
    session = null;
    prices = null;
    highlighted = null;
    railOpen = false;
    packageListing = null;
    loaded = false;
    runners = [];
    policies = new Map();
    serverVersion = null;
    latestRunnerVersion = null;
    agentCatalog = [];
    workspaceRepositories = [];
    agentUpdates = null;
    agentUpdateDraft = null;
    repositoryDrafts.clear();
    usage = [];
    usageRunner = null;
    addingHost = false;
    enrollment = null;
    memberVm = { available: false };
    vmHosts = [];
    issueVms = null;
    issueVmsNeedSetup = false;
    allowance = null;
    pools = { state: "loading" };
    poolChoice = "";
    adoptDenied = null;
    confirmingDelete = null;
    members = [];
  }
  function ownsVm(vm: MemberVm): boolean {
    return vm.userId === undefined || vm.userId === session?.userId;
  }
  function deletableVms(): MemberVm[] {
    const state = memberVm;
    if (!state.available) return [];
    const own = state.vm ? [state.vm] : [];
    return [...own, ...(state.vms ?? []).filter((entry) => entry.id !== state.vm?.id)];
  }
  function deleteDialog(): string {
    const vm = deletableVms().find((entry) => entry.id === confirmingDelete);
    return vm && !vm.deleting ? memberVmDeleteDialogMarkup(vm, { busy }) : "";
  }
  function addsHosts() {
    return manages();
  }
  function owner(): string {
    const id = memberChoice || session?.userId || "";
    return members.some((member) => member.id === id) ? id : (members[0]?.id ?? "");
  }
  function addDialog(now: number, disabled: string, alert: string): string {
    const expired = enrollment !== null && enrollment.expiresAt <= now;
    const picked = members.find((member) => member.id === owner());
    const lands =
      addChoice === "vm_host"
        ? " as a workspace VM host"
        : `, owned by ${picked && picked.id !== session?.userId ? esc(picked.name) : "you"},`;
    const command =
      enrollment?.config && !expired
        ? `<p>Run this on the Linux runner. It installs the runner, writes its config for this Paws and enrolls with a single-use token. The runner appears here${lands} and takes work for every repository; a workspace admin can narrow that on its page.</p><p class="muted">The runner takes one slot per 2 CPUs and 4 GB of memory on the host, from 1 to 16; <code>concurrency</code> in <code>/etc/paws-runner/config.json</code> overrides it.</p><pre class="mono" id="runner-enroll-command">${esc(hostEnrollmentCommand({ ...enrollment, config: enrollment.config }, addChoice === "personal" && dockerAccess))}</pre><div class="between"><p class="muted">The token expires at ${esc(new Date(enrollment.expiresAt).toLocaleTimeString())} and works once.</p><button class="btn" data-runner-enroll-copy data-focus="enroll-copy">Copy command</button></div>`
        : enrollment && !expired
          ? '<p role="alert" class="err">Paws has no public HTTPS address for runners. Set PAWS_PUBLIC_URL and restart Paws.</p>'
          : expired
            ? '<p class="muted">The token expired. Create a new command.</p>'
            : "";
    const provider = memberVm.available ? memberVm.creationProvider : undefined;
    const choice = addChoice === "vm" && !provider ? "personal" : addChoice;
    const choices: [AddChoice, string][] = [
      ["personal", "Runner for a member"],
      ...(provider ? [["vm", "Cloud VM for a member"] as [AddChoice, string]] : []),
      ["vm_host", "Workspace VM host"],
    ];
    const radios = `<fieldset class="flex min-w-0 flex-wrap gap-x-4 gap-y-2"><legend class="sr-only">What to add</legend>${choices.map(([value, label]) => `<label class="runner-consent"><input type="radio" name="runner-add-choice" value="${value}" data-runner-add-choice="${value}" data-focus="add-choice:${value}"${choice === value ? " checked" : ""}${disabled}><span>${label}</span></label>`).join("")}</fieldset>`;
    const picker = `<div class="settings-field"><label for="runner-add-member">Member</label><select id="runner-add-member" data-runner-member data-focus="runner-member"${disabled}>${members.map((member) => `<option value="${esc(member.id)}"${member.id === owner() ? " selected" : ""}>${esc(member.name)}${member.id === session?.userId ? " (you)" : ""}</option>`).join("")}</select></div>`;
    const name = `<label class="field"><span>Runner name</span><input name="host-name" data-focus="host-name" required maxlength="80" autocomplete="off" spellcheck="false" value="${esc(hostName)}"${disabled}></label>`;
    const waiting = addChoice !== "vm_host" && !owner() ? " disabled" : disabled;
    const submit = `<button class="btn primary" type="submit" data-focus="enroll"${waiting}>${enrollment ? "Create a new command" : "Create command"}</button>`;
    const size =
      memberVm.available && provider?.id === "exe-dev" ? memberVmSizeMarkup(memberVm.size) : "";
    const body =
      choice === "vm" && provider && memberVm.available
        ? `${picker}<p>The ${esc(provider.label)} plugin creates the VM and installs the runner. Paws enrolls it for the member.</p>${size}${provider.id === "exe-dev" ? memberVmPoolMarkup(memberVm.size?.pool, pools, { choice: poolChoice, busy }) : ""}<div class="settings-actions"><button class="btn primary" data-vm-create-confirm data-focus="vm-create-confirm"${size ? ' aria-describedby="vm-create-size"' : ""}${waiting}>Create VM</button></div>`
        : addChoice === "vm_host"
          ? `<form id="runner-enrollment" class="flex min-w-0 flex-col gap-3">${name}<div class="grid min-w-0 gap-3 sm:grid-cols-3">${VM_HOST_FIELDS.map(([key, label, min, max]) => `<label class="field"><span>${label}</span><input id="runner-add-${key}" name="${key}" type="number" inputmode="numeric" min="${min}" max="${max}" required data-runner-vm-host="${key}" data-focus="vm-host:${key}" value="${esc(vmHostSize[key])}"${disabled}></label>`).join("")}</div><p class="muted">Each issue VM on this host gets this size. Change it later in Workspace › Issue VMs.</p>${submit}</form>${command}`
          : `<form id="runner-enrollment">${picker}${name}<label class="runner-consent"><input type="checkbox" name="docker-access" data-focus="docker-access"${dockerAccess ? " checked" : ""}${disabled}><span>Docker for agent jobs</span></label><p class="muted">Agent jobs get a rootless Docker daemon of their own when Docker Engine is installed on the runner.</p>${submit}</form>${command}`;
    return `<dialog id="runner-add-dialog" aria-labelledby="runner-add-heading"><div class="dialog-body"><div class="between"><h2 id="runner-add-heading">Add a runner</h2><button class="btn" data-runner-add-close data-focus="add-close">Close</button></div>${alert}${radios}${body}</div></dialog>`;
  }
  async function api<T>(
    path: string,
    body?: unknown,
    timeoutMs = 15_000,
    method = "POST",
  ): Promise<T> {
    if (!available) throw new Error("Connect to your Paws dashboard to see runners.");
    const response = await fetch(path, {
      method: body === undefined ? "GET" : method,
      cache: "no-store",
      signal: AbortSignal.timeout(timeoutMs),
      headers:
        body === undefined
          ? {}
          : {
              "content-type": "application/json",
              "x-paws-csrf": readCsrfToken(document),
            },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const data = (await response.json().catch((caughtError1) => {
      journalCaught(caughtError1, "runners.api.json", null);
      return null;
    })) as { error?: string } | null;
    if (!response.ok)
      throw Object.assign(new Error(data?.error ?? `Runner request failed (${response.status}).`), {
        status: response.status,
      });
    return data as T;
  }
  /** A quiet load refreshes in the background without disabling controls. */
  async function load(quiet = false) {
    const current = ++generation;
    const target = selected;
    if (!quiet) {
      busy = true;
      error = "";
      paint();
    }
    try {
      const list = await api<{
        runners: Runner[];
        serverVersion?: string | null;
        latestRunnerVersion?: string | null;
        minimumRunnerVersion?: string;
        agentVersions?: AgentCatalogEntry[];
        setupRequired?: boolean;
        workspaceReady?: boolean;
      }>("/api/runners");
      if (current !== generation) return;
      setupRequired = list.setupRequired === true;
      workspaceReady = list.workspaceReady === true;
      if (setupRequired) {
        reset();
        return;
      }
      const listedIssueVms =
        target === null
          ? api<{ vms: IssueVmRow[] }>("/api/runners/issue-vms").catch((caught) => {
              journalCaught(caught, "runners.load.issueVms", null);
              return null;
            })
          : null;
      const [identity, activity, hosts, hostListing, limits] = await Promise.all([
        api<Session>("/api/auth/session"),
        target === null
          ? { usage: [] }
          : api<{ usage: Usage[] }>(`/api/runners/usage?runner=${encodeURIComponent(target)}`),
        Promise.all(
          list.runners
            .filter((runner) => runner.status !== "revoked")
            .map((runner) =>
              api<HostPolicy>(`/api/runners/${encodeURIComponent(runner.id)}/policy`).then(
                (value) => [runner.id, value] as const,
                (caughtError1) => {
                  journalCaught(caughtError1, "runners.load.api", null);
                  return null;
                },
              ),
            ),
        ),
        api<{ hosts?: VmHost[]; grant?: { limit: number } | null }>("/api/vm-hosts").catch(
          (caught) => {
            journalCaught(caught, "runners.load.hosts", null);
            return null;
          },
        ),
        api<{ defaultLimit?: number }>("/api/settings/issue-vm/members").catch((caught) => {
          journalCaught(caught, "runners.load.allowance", null);
          return null;
        }),
      ]);
      const issueVmListing = await listedIssueVms;
      if (current !== generation) return;
      if (hostListing?.hosts) vmHosts = hostListing.hosts;
      const providers =
        identity.role === "admin" &&
        hostListing?.hosts?.length === 0 &&
        issueVmListing?.vms?.length === 0
          ? await api<VmProviderStatus>("/api/settings/vm-providers").catch((caught) => {
              journalCaught(caught, "runners.load.vmProviders", null);
              return null;
            })
          : null;
      if (current !== generation) return;
      if (session?.role !== identity.role) issueVms = null;
      issueVms = issueVmListing?.vms ?? issueVms;
      issueVmsNeedSetup =
        providers !== null &&
        !providers.plugins?.some(({ canPlace, status }) => canPlace && status.set && !status.off);
      allowance = hostListing?.grant?.limit ?? limits?.defaultLimit ?? allowance;
      if (identity.role === "admin")
        workspaceRepositories = await api<{ repositories: { repository: string }[] }>(
          "/api/workspaces/repositories",
        ).then(
          (answer) => answer.repositories.map((entry) => entry.repository),
          (caughtError4) => {
            journalCaught(caughtError4, "runners.load.repositories", null);
            return workspaceRepositories;
          },
        );
      if (current !== generation) return;
      const packages =
        identity.role === "admin" &&
        target !== null &&
        list.runners.some((runner) => runner.id === target && runner.status !== "revoked") &&
        hostListing?.hosts &&
        !hostListing.hosts.some((host) => host.id === target)
          ? await api<RunnerPackages>(runnerPackagesPath(target)).catch((caught) => {
              journalCaught(caught, "runners.load.packages", null);
              return { runnerId: target, error: "System packages could not be loaded." };
            })
          : null;
      if (current !== generation) return;
      packageListing = packages;
      // A failed refresh keeps the last state.
      const vm: MemberVmState = await api<MemberVmState>("/api/runners/vm").catch(
        (caughtError2) => {
          journalCaught(caughtError2, "runners.load.api", null);
          return memberVm;
        },
      );
      if (current !== generation) return;
      memberVm = vm;
      // exe.dev's pool list is read once per page, for Create VM and Move to pool.
      if (
        vm.available &&
        pools.state === "loading" &&
        (vm.creationProvider?.id === "exe-dev" ||
          (vm.vms ?? (vm.vm ? [vm.vm] : [])).some((entry) => entry.provider !== "boat"))
      )
        pools = await api<{ available: boolean; pools?: ExeDevPool[] }>(
          "/api/runners/vm/pools",
        ).then(
          (answer) => ({ state: "listed", pools: answer.pools ?? [] }),
          (caughtError3) => {
            journalCaught(caughtError3, "runners.load.pools", null);
            return {
              state: "failed",
              error:
                caughtError3 instanceof Error ? caughtError3.message : "exe.dev did not answer.",
            };
          },
        );
      if (current !== generation) return;
      prices =
        identity.role === "admin"
          ? await api<{ runners?: { runnerId: string; monthlyUsd: number | null }[] }>(
              RUNNER_PRICES_PATH,
            ).then(
              (answer) =>
                answer.runners
                  ? new Map(answer.runners.map((entry) => [entry.runnerId, entry.monthlyUsd]))
                  : null,
              (caught) => {
                journalCaught(caught, "runners.load.prices", null);
                return prices;
              },
            )
          : null;
      if (current !== generation) return;
      if (identity.role === "admin" && target === null) {
        const settings = await api<AgentUpdateSettings>(AGENT_UPDATES_PATH).catch((caught) => {
          journalCaught(caught, "runners.load.agentUpdates", null);
          return agentUpdates;
        });
        if (current !== generation) return;
        agentUpdates = settings?.agentNames ? settings : null;
      } else if (identity.role !== "admin") {
        agentUpdates = null;
        agentUpdateDraft = null;
      }
      runners = listedRunners(list.runners);
      loaded = true;
      serverVersion = list.serverVersion ?? null;
      latestRunnerVersion = list.latestRunnerVersion ?? null;
      minimumRunnerVersion = list.minimumRunnerVersion ?? null;
      agentCatalog = list.agentVersions ?? [];
      policies = new Map(hosts.filter((entry) => entry !== null));
      session = identity;
      usage = activity.usage;
      usageRunner = target;
      stale = "";
      if (!addsHosts()) {
        addingHost = false;
        enrollment = null;
      }
    } catch (caught) {
      journalCaught(caught, "runners.load.api", null);
      if (current !== generation) return;
      const message = caught instanceof Error ? caught.message : "Runners could not be loaded.";
      if (quiet) stale = `Runner status could not be refreshed: ${message}`;
      else error = message;
      if (
        caught instanceof Error &&
        "status" in caught &&
        [401, 403].includes(Number(caught.status))
      ) {
        session = null;
        addingHost = false;
        enrollment = null;
        memberVm = { available: false };
      }
    } finally {
      if (current === generation) {
        if (!quiet) busy = false;
        paint();
      }
    }
  }
  async function change(action: () => Promise<void>, administrator = true) {
    if (busy) return;
    if (administrator ? !manages() : session === null) {
      error = "You do not have permission to update these runner settings.";
      paint();
      return;
    }
    busy = true;
    error = "";
    feedback = "";
    paint();
    try {
      await action();
      await load();
    } catch (caught) {
      journalCaught(caught, "runners.change.action", null);
      error = caught instanceof Error ? caught.message : "The runner change failed.";
    } finally {
      busy = false;
      paint();
    }
  }
  function pauses(runner: Pick<Runner, "id" | "status">): boolean {
    const owns = session !== null && policies.get(runner.id)?.ownerUserId === session.userId;
    return runner.status !== "revoked" && (manages() || owns);
  }
  /** Too narrow for the side panel, so a row opens the runner's page. */
  function narrow(): boolean {
    return window.matchMedia?.("(max-width: 1023px)").matches ?? false;
  }
  function listView(now: number, disabled: string, status: string): string {
    const alert = error ? `<p role="alert" class="err">${esc(error)}</p>` : "";
    const adding = addsHosts() && addingHost;
    const dialog = adding ? addDialog(now, disabled, alert) : "";
    const add =
      '<button class="btn" data-runner-add aria-haspopup="dialog" data-focus="add">Add a runner</button>';
    const listed = runners.length > 0;
    const behind = codingAgentsBehind(runners, agentCatalog);
    const agents = agentCatalog.length || agentUpdates ? codingAgentsButtonMarkup(behind) : "";
    const adds = addsHosts() && (listed || vmHosts.length || busy || error) ? add : "";
    const empty = addsHosts()
      ? `<section class="runner-panel" aria-labelledby="runners-empty-heading"><h2 id="runners-empty-heading">No runners are enrolled</h2><p class="muted">A runner is a Linux machine that runs the coding agents. Paws starts no work until one is enrolled and an agent is signed in on it.</p><ol><li>Select <b>Add a runner</b> and copy the command.</li><li>Run it on the Linux machine. The runner appears here within a minute.</li><li>Open it and sign in to a coding agent, such as Claude or Codex.</li></ol><div class="settings-actions">${add.replace('class="btn"', 'class="btn primary"')}</div></section>`
      : "";
    const vms = deletableVms();
    const vmSection =
      session !== null
        ? vms
            .map((vm) =>
              memberVmMarkup(vm, {
                busy,
                runner: runners.find((entry) => entry.id === vm.runnerId) ?? null,
                own: ownsVm(vm),
              }),
            )
            .join("")
        : "";
    const memberVms = new Map<string, MemberVm>();
    for (const vm of vms) {
      if (vm.runnerId !== null) memberVms.set(vm.runnerId, vm);
    }
    const rows = {
      now,
      serverVersion,
      latestRunnerVersion,
      minimumRunnerVersion,
      memberVms,
      issueVms,
      prices,
      selected: highlighted,
    };
    const hostIds = new Set(vmHosts.map((host) => host.id));
    const own = runners.filter(
      (runner) => runner.ownerUserId === session?.userId && !hostIds.has(runner.id),
    );
    const others = runners.filter(
      (runner) => runner.ownerUserId !== session?.userId && !hostIds.has(runner.id),
    );
    const issueVmRows = issueVmsMarkup(issueVms, issueVmsNeedSetup, now, (runnerId) => {
      const runner = runners.find((entry) => entry.id === runnerId);
      return runner ? runnerAgentNotes(runner).map(noteMarkup).join("") : "";
    });
    const sections = !loaded
      ? ""
      : !listed && !vmHosts.length && empty
        ? issueVmRows
        : `${yourRunnersMarkup(own, rows)}${vmHostsMarkup(vmHosts, { ...rows, runners, allowance })}${issueVmRows}${manages() ? membersRunnersMarkup(others, rows) : ""}`;
    const tally = loaded ? runnerTallyMarkup(runners, vmHosts, rows) : "";
    const chosen = railOpen ? highlighted : null;
    const host = vmHosts.find((entry) => entry.id === chosen);
    const runner = runners.find((entry) => entry.id === chosen);
    const target = runner ?? host;
    const controls = {
      ...rows,
      manages: manages(),
      pauses: target ? pauses(target) : false,
      busy,
    };
    const rail = host
      ? vmHostRailMarkup(host, controls, runner)
      : runner
        ? runnerRailMarkup(runner, controls)
        : "";
    const settings = manages() ? agentUpdatesMarkup(agentUpdates, agentUpdateDraft, busy, now) : "";
    const keys = target || listed || vmHosts.length ? ROW_SHORTCUTS : [];
    return `<div class="runner-page"${prices ? " data-prices" : ""}${rail ? " data-rail" : ""}>${toolbar("Runners", "", `${agents}${adds}`, tally)}<div class="runner-list"><div class="runner-notices">${adding || showingAgents ? "" : alert + status}</div>${vmSection}${sections}${!busy && !listed && !vmHosts.length && !error ? empty : ""}</div>${rail}${keyboardFooter({ shortcuts: [...keys, ["?", "all shortcuts"]] })}${showingAgents && agents ? agentCatalogMarkup(agentCatalog, runners, now, { manages: manages(), busy, behind, notice: alert + status, settings }) : ""}${dialog}${deleteDialog()}</div>`;
  }
  function detailView(id: string, now: number, notices: string): string {
    const list = routeHref({ view: "runners", id: null });
    const back = `<nav class="crumbs" aria-label="Breadcrumb"><a href="${list}" data-focus="back">All runners</a></nav>`;
    const runner = runners.find((entry) => entry.id === id);
    if (!runner)
      return `<div class="runner-detail"><h1 class="sr-only">Runners</h1>${back}${notices}${loaded ? `<p>This runner is not enrolled with your workspace. <a href="${list}">Choose another runner</a>.</p>` : ""}</div>`;
    const runnerVm = deletableVms().find((entry) => entry.runnerId === runner.id);
    return `<div class="runner-detail"><h1 class="sr-only">Runners</h1>${back}${notices}${runnerDetailMarkup(
      runner,
      {
        now,
        serverVersion,
        policy: policies.get(runner.id) ?? null,
        userId: session?.userId ?? null,
        role: session?.role ?? null,
        busy,
        ...(concurrencyDrafts.has(runner.id)
          ? { concurrencyDraft: concurrencyDrafts.get(runner.id)! }
          : {}),
        ...(fixSlotsDrafts.has(runner.id) ? { fixSlotsDraft: fixSlotsDrafts.get(runner.id)! } : {}),
        ...(priorityDrafts.has(runner.id) ? { priorityDraft: priorityDrafts.get(runner.id)! } : {}),
        ...(priorityErrors.has(runner.id) ? { priorityError: priorityErrors.get(runner.id)! } : {}),
        ...(repositoryDrafts.has(runner.id)
          ? { repositoryDraft: repositoryDrafts.get(runner.id)! }
          : {}),
        workspaceRepositories,
        catalog: agentCatalog,
        packages: packageListing?.runnerId === id ? packageListing : null,
        ...(prices ? { price: prices.get(runner.id) ?? null } : {}),
      },
    )}${runnerVm ? runnerVmMarkup(runnerVm, { busy, pools, denied: adoptDenied }) : ""}<section class="runner-block" aria-labelledby="runner-history-heading"><div class="runner-block-head"><h3 id="runner-history-heading">Execution history</h3></div>${usageRunner === id ? runnerHistoryMarkup(usage) : '<p class="muted">Loading execution history…</p>'}</section>${deleteDialog()}</div>`;
  }
  function markup(open: ReadonlySet<string>): string {
    if (setupRequired)
      return `<div class="runner-page">${toolbar("Runners", "", "")}<section class="runner-panel" aria-labelledby="runner-setup-heading"><h2 id="runner-setup-heading">Set up remote runners</h2><p class="muted">Connect a Linux runner to execute work for Paws.</p><ol>${workspaceReady ? "" : '<li>Configure workspace sign-in over HTTPS. <a href="https://github.com/pmdroid/paws-app/blob/main/docs/workspace-access.md" target="_blank" rel="noopener noreferrer">Open the workspace setup guide</a>.</li>'}<li>Set <code>PAWS_RUNNER_HOST</code> to the address runners connect to, and <code>PAWS_RUNNER_PORT</code> (usually 8788), in the Paws service environment, then restart Paws.</li></ol><button class="btn" data-runners-setup data-focus="setup"${busy ? " disabled" : ""}>${busy ? "Checking setup…" : "Check setup"}</button>${error ? `<p role="alert" class="err">${esc(error)}</p>` : ""}<details data-details="runner-setup-details"><summary>Setup details</summary><p>After setup, select <b>Add a runner</b> and run its command on the Linux runner.</p></details></section></div>`;
    const disabled = busy ? " disabled" : "";
    const now = Date.now();
    const status = `${stale ? `<p class="muted">${esc(stale)}</p>` : ""}<p role="status">${busy && !loaded ? "Loading runners…" : esc(feedback)}</p>`;
    const html =
      selected === null
        ? listView(now, disabled, status)
        : detailView(
            selected,
            now,
            `${error ? `<p role="alert" class="err">${esc(error)}</p>` : ""}${status}`,
          );
    return html.replace(/<details([^>]*) data-details="([^"]+)"/g, (match, before, key) =>
      open.has(key) ? `<details${before} data-details="${key}" open` : match,
    );
  }
  function paint() {
    if (!root?.isConnected) return;
    if (!available) {
      painted = "";
      renderMarkup(
        root,
        '<h1 class="sr-only">Runners</h1><p>Connect to your Paws dashboard to see runners.</p>',
      );
      return;
    }
    const open = new Set(
      [...root.querySelectorAll<HTMLDetailsElement>("details[data-details]")]
        .filter((details) => details.open)
        .map((details) => details.dataset.details!),
    );
    const html = markup(open);
    if (html === painted) return;
    const active = document.activeElement;
    const focused =
      active instanceof HTMLElement && root.contains(active) ? active.dataset.focus : undefined;
    const key = focused ?? pendingFocus;
    painted = html;
    const rail = root.querySelector<HTMLElement>("[data-runner-rail]");
    const scrolled = rail && ([rail.dataset.runnerRail, rail.scrollTop] as const);
    renderMarkup(root, html);
    const next = root.querySelector<HTMLElement>("[data-runner-rail]");
    if (next && scrolled && next.dataset.runnerRail === scrolled[0]) next.scrollTop = scrolled[1];
    bind();
    const target = key
      ? [...root.querySelectorAll<HTMLElement>("[data-focus]")].find(
          (element) => element.dataset.focus === key,
        )
      : undefined;
    if (target && !(target as HTMLButtonElement).disabled) {
      if (document.activeElement !== target) target.focus({ preventScroll: true });
      pendingFocus = null;
    } else pendingFocus = busy ? (key ?? null) : null;
  }
  function refocus(key: string | null) {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    pendingFocus = key;
  }
  function show(id: string, focus = false) {
    highlighted = id;
    railOpen = true;
    if (focus) refocus(`open:${id}`);
    paint();
  }
  function closeRail() {
    railOpen = false;
    refocus(highlighted === null ? null : `open:${highlighted}`);
    paint();
  }
  function shortcut(key: string): boolean {
    if (!root?.isConnected || selected !== null) return false;
    const rows = [...root.querySelectorAll<HTMLElement>("[data-runner-row]")];
    if (key === "Escape") {
      if (!railOpen) return false;
      closeRail();
      return true;
    }
    if (!rows.length) return false;
    const at = rows.findIndex((row) => row.dataset.runnerRow === highlighted);
    if (key === "j" || key === "k") {
      const next = at < 0 ? 0 : Math.min(rows.length - 1, Math.max(0, at + (key === "j" ? 1 : -1)));
      highlighted = rows[next]!.dataset.runnerRow!;
      refocus(`open:${highlighted}`);
      paint();
      root
        .querySelector<HTMLElement>("[data-runner-row][data-selected]")
        ?.scrollIntoView({ block: "nearest" });
      return true;
    }
    if (at < 0) return false;
    if (key === "Enter") {
      if (document.activeElement?.closest("a, button, summary")) return false;
      show(highlighted!);
      return true;
    }
    if (key === "p") {
      const runner = runners.find((entry) => entry.id === highlighted);
      if (!runner || busy || !pauses(runner)) return false;
      setStatus(runner.id, runner.status === "active" ? "paused" : "active");
      return true;
    }
    return false;
  }
  function setStatus(id: string, status: string) {
    void change(async () => {
      await api(`/api/runners/${encodeURIComponent(id)}/status`, { status });
      feedback = "Runner status updated.";
    });
  }
  function bind() {
    for (const row of root!.querySelectorAll<HTMLElement>("[data-runner-row]"))
      row.addEventListener("click", (event) => {
        const id = row.dataset.runnerRow!;
        const link = row.querySelector<HTMLAnchorElement>('[data-focus^="open:"]');
        const control = (event.target as HTMLElement).closest("a, button, summary");
        if (control && control !== link) return;
        const open = railOpen && highlighted === id;
        if (control) {
          if (open || narrow() || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
            return;
          event.preventDefault();
          show(id, true);
        } else if (narrow()) link?.click();
        else if (open) closeRail();
        else show(id);
      });
    root!.querySelector("[data-runner-rail-close]")?.addEventListener("click", closeRail);
    const updatesForm = root!.querySelector<HTMLFormElement>("[data-agent-updates]");
    updatesForm?.addEventListener("change", () => {
      if (!agentUpdates || busy) return;
      const fields = new FormData(updatesForm);
      agentUpdateDraft = {
        newRunners: fields.has("newRunners"),
        daily: fields.has("daily"),
        hourUtc: Number(fields.get("hourUtc")),
        agents: Object.fromEntries(
          agentUpdates.agentNames.map((agent) => [agent, fields.has(`agent:${agent}`)]),
        ),
      };
      if (!agentUpdatesDirty(agentUpdates, agentUpdateDraft)) agentUpdateDraft = null;
      paint();
    });
    updatesForm?.addEventListener("submit", (event) => {
      event.preventDefault();
      if (!agentUpdates || !agentUpdateDraft || !agentUpdatesDirty(agentUpdates, agentUpdateDraft))
        return;
      const draft = agentUpdateDraft;
      const lastDaily = agentUpdates.lastDaily;
      void change(async () => {
        const saved = await api<Omit<AgentUpdateSettings, "lastDaily">>(
          AGENT_UPDATES_PATH,
          draft,
          undefined,
          "PUT",
        );
        agentUpdates = { ...saved, lastDaily };
        agentUpdateDraft = null;
        feedback = "Agent update settings saved.";
      });
    });
    root!.querySelector("[data-runners-setup]")?.addEventListener("click", () => void load());
    root!
      .querySelector<HTMLSelectElement>("[data-vm-pool]")
      ?.addEventListener("change", (event) => {
        poolChoice = (event.target as HTMLSelectElement).value;
      });
    for (const form of root!.querySelectorAll<HTMLFormElement>("form[data-vm-move]"))
      form.addEventListener("submit", (event) => {
        event.preventDefault();
        const id = form.dataset.vmMove!;
        const pool = form.querySelector<HTMLSelectElement>("select")!.value;
        void change(async () => {
          try {
            // exe.dev's /exec answers within 30 s, so wait a little longer than that.
            memberVm = await api<MemberVmState>("/api/runners/vm/pool", { id, pool }, 40_000);
            feedback = `exe.dev moved the VM to pool ${pool}.`;
          } catch (caught) {
            // exe.dev refused the token: leave the action out and say why in exe.dev's words.
            if (!(caught instanceof Error && "status" in caught && caught.status === 403))
              throw caught;
            journalCaught(caught, "runners.move.api", null);
            adoptDenied = caught.message;
          }
        }, false);
      });
    root!.querySelector("[data-vm-create-confirm]")?.addEventListener("click", () => {
      const memberUserId = owner();
      const provider = memberVm.available ? memberVm.creationProvider : undefined;
      if (!memberUserId || !provider) return;
      void change(async () => {
        memberVm = await api<MemberVmState>("/api/runners/vm", {
          memberUserId,
          provider: provider.id,
          ...(poolChoice && provider.id === "exe-dev" ? { pool: poolChoice } : {}),
        });
        addingHost = false;
        refocus("add");
      }, false);
    });
    for (const input of root!.querySelectorAll<HTMLInputElement>("[data-runner-add-choice]"))
      input.addEventListener("change", () => {
        addChoice = input.value as AddChoice;
        enrollment = null;
        error = "";
        paint();
      });
    root!
      .querySelector<HTMLSelectElement>("[data-runner-member]")
      ?.addEventListener("change", (event) => {
        memberChoice = (event.target as HTMLSelectElement).value;
        enrollment = null;
        paint();
      });
    for (const input of root!.querySelectorAll<HTMLInputElement>("[data-runner-vm-host]"))
      input.addEventListener("input", () => {
        vmHostSize[input.dataset.runnerVmHost as keyof typeof vmHostSize] = input.value;
      });
    for (const button of root!.querySelectorAll<HTMLElement>("[data-vm-retry]"))
      button.addEventListener("click", () => {
        const id = button.dataset.vmRetry!;
        void change(async () => {
          memberVm = await api<MemberVmState>("/api/runners/vm/retry", { id });
          refocus(`vm-heading:${id}`);
        }, false);
      });
    for (const button of root!.querySelectorAll<HTMLElement>("[data-vm-delete]"))
      button.addEventListener("click", () => {
        confirmingDelete = button.dataset.vmDelete!;
        refocus("vm-delete-cancel");
        paint();
      });
    const removing = root!.querySelector<HTMLDialogElement>("#vm-delete-dialog");
    if (removing) {
      removing.showModal();
      removing.addEventListener("close", () => {
        if (!removing.isConnected || confirmingDelete === null) return;
        const id = confirmingDelete;
        confirmingDelete = null;
        refocus(`vm-delete:${id}`);
        paint();
      });
      removing.addEventListener("click", (event) => {
        if (event.target === removing) removing.close();
      });
      removing
        .querySelector("[data-vm-delete-cancel]")
        ?.addEventListener("click", () => removing.close());
      const confirm = removing.querySelector<HTMLElement>("[data-vm-delete-confirm]");
      confirm?.addEventListener("click", () => {
        const id = confirm.dataset.vmDeleteConfirm!;
        confirmingDelete = null;
        void change(async () => {
          memberVm = await api<MemberVmState>("/api/runners/vm/delete", { id });
          refocus(`vm-delete-progress:${id}`);
        }, false);
      });
    }
    for (const [attribute, force] of [
      ["vmDeleteRetry", false],
      ["vmDeleteForce", true],
    ] as const)
      for (const button of root!.querySelectorAll<HTMLElement>(
        `[data-${attribute === "vmDeleteRetry" ? "vm-delete-retry" : "vm-delete-force"}]`,
      ))
        button.addEventListener("click", () => {
          const id = button.dataset[attribute]!;
          void change(async () => {
            memberVm = await api<MemberVmState>("/api/runners/vm/delete", {
              id,
              ...(force ? { force: true } : {}),
            });
            refocus(`vm-delete-progress:${id}`);
          }, false);
        });
    const openAddRunner = (choice: AddChoice) => {
      addingHost = true;
      addChoice = choice;
      memberChoice = "";
      members = [];
      enrollment = null;
      refocus("host-name");
      paint();
      void api<{ members?: WorkspaceMember[] }>("/api/workspaces/members").then(
        (answer) => {
          members = addRunnerMembers(answer.members ?? [], session?.userId ?? "");
          paint();
        },
        (caught) => {
          journalCaught(caught, "runners.members.api", null);
          error = caught instanceof Error ? caught.message : "Members could not be loaded.";
          paint();
        },
      );
    };
    root!
      .querySelector("[data-runner-add]")
      ?.addEventListener("click", () => openAddRunner("personal"));
    root!.querySelector("[data-add-vm-host]")?.addEventListener("click", (event) => {
      event.preventDefault();
      openAddRunner("vm_host");
    });
    const dialog = root!.querySelector<HTMLDialogElement>("#runner-add-dialog");
    if (dialog) {
      dialog.showModal();
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
      dialog.addEventListener("close", () => {
        if (!dialog.isConnected || !addingHost) return;
        addingHost = false;
        enrollment = null;
        error = "";
        refocus("add");
        paint();
      });
      dialog.addEventListener("click", (event) => {
        if (event.target === dialog) dialog.close();
      });
      dialog
        .querySelector("[data-runner-add-close]")
        ?.addEventListener("click", () => dialog.close());
    }
    root!
      .querySelector<HTMLInputElement>('input[name="host-name"]')
      ?.addEventListener("input", (event) => {
        hostName = (event.target as HTMLInputElement).value;
      });
    root!
      .querySelector<HTMLInputElement>('input[name="docker-access"]')
      ?.addEventListener("change", (event) => {
        dockerAccess = (event.target as HTMLInputElement).checked;
        paint();
      });
    root!.querySelector("#runner-enrollment")?.addEventListener("submit", (event) => {
      event.preventDefault();
      if (addChoice !== "vm_host" && !owner()) return;
      void change(async () => {
        // A refused request must not leave the previous command on screen.
        enrollment = null;
        enrollment = await api<HostEnrollment>(
          "/api/runners/enrollments",
          addChoice === "vm_host"
            ? {
                name: hostName.trim(),
                kind: "vm_host",
                vmHost: Object.fromEntries(
                  VM_HOST_FIELDS.map(([key]) => [key, Number(vmHostSize[key])]),
                ),
              }
            : { name: hostName.trim(), kind: "personal", ownerUserId: owner() },
        );
        refocus("enroll-copy");
      }, false);
    });
    root!.querySelector("[data-runner-enroll-copy]")?.addEventListener("click", () => {
      if (!enrollment?.config) return;
      const value = hostEnrollmentCommand(
        { ...enrollment, config: enrollment.config },
        addChoice === "personal" && dockerAccess,
      );
      void Promise.resolve()
        .then(() => navigator.clipboard.writeText(value))
        .then(
          () => {
            error = "";
            feedback = "Command copied. Run it on the runner.";
          },
          (caughtError2) => {
            journalCaught(caughtError2, "runners.bind.then", null);
            error = "The command could not be copied. Select it and copy it by hand.";
          },
        )
        .finally(paint);
    });
    for (const button of root!.querySelectorAll<HTMLElement>("[data-runner-copy]"))
      button.addEventListener("click", () => {
        const value = button.dataset.runnerCopy!;
        // The clipboard API is missing outside secure contexts, so failures say the ID instead.
        void Promise.resolve()
          .then(() => navigator.clipboard.writeText(value))
          .then(
            () => {
              error = "";
              feedback = "Runner ID copied.";
            },
            (caughtError3) => {
              journalCaught(caughtError3, "runners.bind.then", null);
              error = `The runner ID could not be copied. It is ${value}.`;
            },
          )
          .finally(paint);
      });
    for (const form of root!.querySelectorAll<HTMLFormElement>("form[data-runner-concurrency]")) {
      const runnerId = form.dataset.runnerConcurrency!;
      const input = form.querySelector<HTMLInputElement>('input[name="concurrency"]')!;
      input.addEventListener("input", () => concurrencyDrafts.set(runnerId, input.value));
      form.addEventListener("submit", (event) => {
        event.preventDefault();
        const ceiling = runners.find((entry) => entry.id === runnerId)?.concurrency?.ceiling;
        const value = Number(input.value);
        if (
          !/^\d+$/.test(input.value.trim()) ||
          value < 1 ||
          (ceiling != null && value > ceiling)
        ) {
          error = `Slots must be from 1 to ${ceiling ?? 16}, the limit set on the runner.`;
          paint();
          return;
        }
        void change(async () => {
          await api(`/api/runners/${encodeURIComponent(runnerId)}/concurrency`, {
            concurrency: value,
          });
          concurrencyDrafts.delete(runnerId);
          feedback = "Slots saved. The runner applies it to new work at its next heartbeat.";
        });
      });
    }
    for (const form of root!.querySelectorAll<HTMLFormElement>("form[data-runner-fix-slots]")) {
      const runnerId = form.dataset.runnerFixSlots!;
      const input = form.querySelector<HTMLInputElement>('input[name="fixSlots"]')!;
      input.addEventListener("input", () => fixSlotsDrafts.set(runnerId, input.value));
      form.addEventListener("submit", (event) => {
        event.preventDefault();
        void change(async () => {
          await api(`/api/runners/${encodeURIComponent(runnerId)}/fix-slots`, {
            fixSlots: Number(input.value),
          });
          fixSlotsDrafts.delete(runnerId);
          feedback = "Runner settings saved.";
        }, false);
      });
    }
    for (const form of root!.querySelectorAll<HTMLFormElement>("form[data-runner-priority]")) {
      const runnerId = form.dataset.runnerPriority!;
      const input = form.querySelector<HTMLInputElement>('input[name="priority"]')!;
      input.addEventListener("input", () => priorityDrafts.set(runnerId, input.value));
      form.addEventListener("submit", (event) => {
        event.preventDefault();
        priorityDrafts.set(runnerId, input.value);
        priorityErrors.delete(runnerId);
        void change(async () => {
          try {
            await api(
              `/api/runners/${encodeURIComponent(runnerId)}/priority`,
              { priority: Number(input.value) },
              15_000,
              "PUT",
            );
          } catch (caught) {
            journalCaught(caught, "runners.priority.save", null);
            priorityErrors.set(
              runnerId,
              caught instanceof Error ? caught.message : "The priority change failed.",
            );
            return;
          }
          priorityDrafts.delete(runnerId);
          feedback = "Runner priority saved.";
        });
      });
    }
    for (const form of root!.querySelectorAll<HTMLFormElement>("form[data-runner-test-capacity]")) {
      const runnerId = form.dataset.runnerTestCapacity!;
      form.addEventListener("submit", (event) => {
        event.preventDefault();
        const [cpus, memoryGb] = ["cpus", "memoryGb"].map((name) =>
          form.querySelector<HTMLInputElement>(`input[name="${name}"]`)!.value.trim(),
        );
        void change(async () => {
          await api(`/api/runners/${encodeURIComponent(runnerId)}/policy`, {
            testCapacity:
              cpus || memoryGb ? { cpus: Number(cpus), memoryGb: Number(memoryGb) } : null,
          });
          feedback = "Test capacity saved. It applies to the next test check that starts.";
        });
      });
    }
    for (const form of root!.querySelectorAll<HTMLFormElement>("form[data-runner-repositories]")) {
      const runnerId = form.dataset.runnerRepositories!;
      const all = form.querySelector<HTMLInputElement>('input[name="all"]')!;
      const boxes = [...form.querySelectorAll<HTMLInputElement>('input[name="repository"]')];
      const chosen = () =>
        all.checked ? null : boxes.filter((box) => box.checked).map((box) => box.value);
      form.addEventListener("change", () => {
        repositoryDrafts.set(runnerId, chosen());
        paint();
      });
      form.addEventListener("submit", (event) => {
        event.preventDefault();
        const repositories = chosen();
        if (repositories !== null && repositories.length === 0) {
          error = "Choose at least one repository, or All repositories.";
          paint();
          return;
        }
        void change(async () => {
          await api(`/api/runners/${encodeURIComponent(runnerId)}/repositories`, {
            repositories,
          });
          repositoryDrafts.delete(runnerId);
          feedback = "Repositories saved. New work on this runner follows them.";
        });
      });
    }
    root!.querySelector("[data-agents-open]")?.addEventListener("click", () => {
      showingAgents = true;
      error = "";
      feedback = "";
      refocus("agents-close");
      paint();
    });
    const agentsDialog = root!.querySelector<HTMLDialogElement>("#agents-dialog");
    if (agentsDialog) {
      if (!agentsDialog.open) agentsDialog.showModal();
      agentsDialog.addEventListener("close", () => {
        if (!agentsDialog.isConnected || !showingAgents) return;
        showingAgents = false;
        refocus("agents-open");
        paint();
      });
      agentsDialog.addEventListener("click", (event) => {
        if (event.target === agentsDialog) agentsDialog.close();
      });
      agentsDialog
        .querySelector("[data-agents-close]")
        ?.addEventListener("click", () => agentsDialog.close());
    }
    root!.querySelector("[data-agents-update-all]")?.addEventListener(
      "click",
      () =>
        void change(async () => {
          const result = await api<{ requested: number }>(
            "/api/runners/coding-agents/update-all",
            {},
          );
          feedback = result.requested
            ? `Sent ${result.requested} coding agent ${result.requested === 1 ? "update" : "updates"} to your runners.`
            : "Every runner already runs or is installing the newest eligible versions.";
        }),
    );
    for (const button of root!.querySelectorAll<HTMLElement>("[data-session-move]"))
      button.addEventListener(
        "click",
        () =>
          void change(async () => {
            await api(
              `/api/runners/${encodeURIComponent(button.dataset.runner!)}/sessions/${encodeURIComponent(button.dataset.sessionMove!)}/move`,
              {},
            );
            feedback =
              "Asked the runner to hand the session over. It moves at the agent's next safe point.";
          }),
      );
    for (const button of root!.querySelectorAll<HTMLElement>("[data-runner-move-all]"))
      button.addEventListener(
        "click",
        () =>
          void change(async () => {
            const result = await api<{ moving: number }>(
              `/api/runners/${encodeURIComponent(button.dataset.runnerMoveAll!)}/sessions/move`,
              {},
            );
            feedback = result.moving
              ? `Asked the runner to hand over ${sessionCount(result.moving)}. Each moves at the agent's next safe point.`
              : "Every session on this runner is already moving.";
          }),
      );
    for (const button of root!.querySelectorAll<HTMLElement>("[data-runner-status]"))
      button.addEventListener("click", () =>
        setStatus(button.dataset.runner!, button.dataset.runnerStatus!),
      );
  }
  function poll() {
    if (!root?.isConnected) {
      stopPolling?.();
      stopPolling = null;
      return;
    }
    if (!busy) void load(true);
  }
  return {
    mount(
      element: HTMLElement,
      engine: string | null,
      source: string | undefined,
      runnerId: string | null,
    ) {
      const nextConnection = `${engine}:${source}`;
      const moved = selected !== runnerId;
      selected = runnerId;
      if (moved) {
        feedback = "";
        error = "";
      }
      if (root === element && connection === nextConnection) {
        if (moved && available) {
          painted = "";
          void load();
        }
        return;
      }
      root = element;
      connection = nextConnection;
      painted = "";
      available =
        engine !== null && new URL(engine).origin === location.origin && source === "live";
      if (!available) {
        generation++;
        stopPolling?.();
        stopPolling = null;
        reset();
        setupRequired = false;
        workspaceReady = false;
        renderMarkup(
          element,
          '<h1 class="sr-only">Runners</h1><p>Connect to your Paws dashboard to see runners.</p>',
        );
        return;
      }
      stopPolling ??= livePoll(poll, RUNNER_POLL_MS);
      void load();
    },
    refresh() {
      if (!busy) return load();
    },
    shortcut,
  };
}

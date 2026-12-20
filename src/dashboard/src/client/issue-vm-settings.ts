import { journalCaught } from "../journal";
import { readCsrfToken } from "./csrf";
import { durationLabel, esc } from "./format";
import { routeHref } from "./route";
import { issueVmPhaseLabel, issueVmProviderLabel } from "./issue-vms";
import type { VmProviderStatus } from "./vm-provider-catalogue";
import { settingsAreEditable } from "./settings-pages";
import { renderMarkup } from "./theme";

type Limits = { perMember: number; workspaceMax: number; deleteAfterHours: number };
type Grant = { id: string; memberUserId: string; limit: number; endsAt: number };
type Member = {
  userId: string;
  name: string | null;
  role: string;
  inUse: { total: number };
  limit: number;
  grant: Grant | null;
};
type FailingDelete = { id: string; itemId: string; memberUserId: string; failure: string | null };
type HostSize = Record<string, number | null>;
type Host = {
  runnerId: string;
  vmHost: boolean;
  settings: HostSize;
  slots: { slots: number; reason: string };
};
type Note = { text: string; failed: boolean };
type CatalogSize = { vcpus: number; memoryGb: number; diskGb: number; hourlyUsd: number };
type Spend = {
  month: string;
  spentUsd: number;
  monthlyLimitUsd: number;
  catalog?: { checkedAt: string; sizes: Record<string, CatalogSize[]> };
};

const LIMITS: [keyof Limits, string, number, number][] = [
  ["perMember", "Issues each member may run at once", 0, 50],
  ["workspaceMax", "Issues the whole workspace may run at once", 1, 500],
  ["deleteAfterHours", "Delete a sleeping VM after (hours)", 1, 1440],
];
const SIZE: [string, string, number, number][] = [
  ["vmVcpus", "vCPUs per VM", 1, 32],
  ["vmMemoryGb", "Memory per VM (GB)", 1, 128],
  ["vmDiskGb", "Disk per VM (GB)", 10, 500],
  ["reserveVcpus", "vCPUs kept for the host", 0, 64],
  ["reserveMemoryGb", "Memory kept for the host (GB)", 0, 256],
  ["slotCap", "Most VMs at once (blank for no limit)", 1, 64],
];
const REASON: Record<string, string> = {
  cpu: "limited by vCPUs",
  memory: "limited by memory",
  disk: "limited by disk",
  cap: "limited by the slot cap",
  unknown: "the runner has not reported its CPUs and memory yet",
};
const DAY = 86_400_000;
const usd = (value: number) => `$${value.toFixed(2)}`;
const hourlyUsd = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  maximumFractionDigits: 6,
});

function catalogMarkup(catalog: NonNullable<Spend["catalog"]>, status: VmProviderStatus | null) {
  const date = esc(catalog.checkedAt);
  const titles = new Map(
    status
      ? status.plugins.map(({ id, label }) => [id, label] as const)
      : Object.keys(catalog.sizes).map((id) => [id, issueVmProviderLabel(id)] as const),
  );
  const providers = [...titles]
    .flatMap(([id, label]) => {
      const sizes = catalog.sizes[id];
      if (!sizes?.length) return [];
      const rows = sizes
        .map(
          ({ vcpus, memoryGb, diskGb, hourlyUsd: rate }) =>
            `<tr><td>${vcpus}</td><td>${memoryGb}</td><td>${diskGb}</td><td>${hourlyUsd.format(rate)}</td></tr>`,
        )
        .join("");
      return `<tbody aria-label="${esc(label)}"><tr><th scope="rowgroup" colspan="4">${esc(label)}</th></tr>${rows}</tbody>`;
    })
    .join("");
  if (!providers) return "";
  return `<div class="col"><p class="sub">Hourly prices checked <time datetime="${date}">${date}</time></p><table aria-label="Issue VM hourly prices"><thead><tr><th scope="col">vCPU</th><th scope="col">Memory (GB)</th><th scope="col">Disk (GB)</th><th scope="col">USD/hr</th></tr></thead>${providers}</table></div>`;
}

async function request<T>(engine: string, path: string, method = "GET", body?: unknown) {
  const response = await fetch(new URL(path, engine), {
    method,
    cache: "no-store",
    headers: {
      Accept: "application/json",
      ...(method === "GET"
        ? {}
        : { "Content-Type": "application/json", "x-paws-csrf": readCsrfToken(document) }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const data = await response.json().catch((error: unknown) => {
    journalCaught(error, "issue-vm-settings.request.json", null);
    return {};
  });
  if (!response.ok)
    throw new Error(
      typeof data.error === "string" ? data.error : `Request failed (${response.status}).`,
    );
  return data as T;
}

const DEBUG_PATH = "/api/settings/issue-vm/debug";
const TEST_IDENTIFIER = /^[A-Z][A-Z0-9]{0,15}-[1-9][0-9]{0,8}$/;
type DebugResult = {
  identifier: string;
  linearUrl: string;
  delegated: boolean;
  pawsUrl?: string | null;
  sessionStartedAt?: number | null;
  phase?: { phase: string; provider: string | null; since: number; detail: string | null } | null;
};

function testIssueSession(result: DebugResult) {
  if (result.sessionStartedAt == null || !Number.isFinite(result.sessionStartedAt)) return "";
  const date = new Date(result.sessionStartedAt);
  if (!Number.isFinite(date.getTime())) return "";
  return `<p class="sub">Paws session started <time datetime="${date.toISOString()}">${esc(date.toLocaleString())}</time>. An existing run or heartbeat does not prove a fresh install.</p>`;
}

function testIssueLinks(result: DebugResult) {
  let linear = "";
  try {
    const target = new URL(result.linearUrl);
    if (target.origin === "https://linear.app" && !target.username && !target.password)
      linear = `<a class="btn" href="${esc(target.href)}" target="_blank" rel="noopener noreferrer">Open in Linear</a>`;
  } catch (error) {
    journalCaught(error, "issue-vm-settings.debug-link", null);
  }
  const paws =
    result.pawsUrl && /^\/dashboard\/issues\/[A-Za-z0-9_%.-]+$/.test(result.pawsUrl)
      ? `<a class="btn" href="${esc(result.pawsUrl)}">Open Paws issue</a>`
      : "";
  return `<div class="row flex-wrap">${linear}${paws}</div>`;
}

function testIssueStatus(result: DebugResult) {
  const phase = result.phase;
  if (!phase)
    return result.delegated
      ? "Delegated to Paws. No Issue VM lifecycle has been reported yet."
      : "Not delegated to Paws. Open the issue in Linear and choose Delegate to Paws, then refresh status here.";
  const provider = phase.provider ? ` · ${issueVmProviderLabel(phase.provider)}` : "";
  const elapsed = Number.isFinite(phase.since)
    ? ` · ${durationLabel(Math.max(0, Date.now() - phase.since))}`
    : "";
  return esc(`${issueVmPhaseLabel(phase.phase)}${provider}${elapsed}`);
}

const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);

function field(id: string, name: string, label: string, value: string, min: number, max: number) {
  return `<div class="settings-field"><label for="${id}">${label}</label><input id="${id}" name="${name}" type="number" inputmode="numeric" min="${min}" max="${max}" value="${esc(value)}"><p class="sub">${min} to ${max}</p></div>`;
}

export function createIssueVmSettings() {
  let root: HTMLElement | undefined;
  let engine: string | null = null;
  let limits: Limits | null = null;
  let spend: Spend | null = null;
  let providers: VmProviderStatus | null = null;
  let members: Member[] = [];
  let failingDeletes: FailingDelete[] = [];
  let runners: { id: string; name: string; ownerUserId?: string }[] = [];
  let viewer: string | null = null;
  let hosts = new Map<string, Host>();
  let notes: Record<string, Note> = {};
  let busy = false;
  let recipient = "";
  let debugAllowed = false;
  let debugIdentifier = "";
  let debugResult: DebugResult | null = null;
  let debugBusy = false;
  // Invalidates responses both across edits and when mounting another view.
  let debugCheck = 0;
  let debugMount = 0;
  const admin = () => settingsAreEditable();
  const note = (key: string) => {
    const entry = notes[key];
    return entry
      ? `<p class="settings-message${entry.failed ? " err" : ""}" role="${entry.failed ? "alert" : "status"}" data-note="${key}">${esc(entry.text)}</p>`
      : "";
  };
  const section = (title: string, body: string, id = "") =>
    `<section class="settings-section${id ? ` scroll-mt-28" id="${id}` : ""}"><div class="settings-label"><h2>${title}</h2></div><div class="col min-w-0">${body}</div></section>`;
  const off = () => (busy ? " disabled" : "");
  const editor = (id: string, label: string, body: string) =>
    `<details id="${id}"><summary class="btn">${label}</summary>${body}</details>`;
  const values = (pairs: [string, string][]) =>
    `<div class="kv">${pairs.map(([key, value]) => `<span class="sub">${key}</span><span>${value}</span>`).join("")}</div>`;
  const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;
  const limitsSection = () => {
    if (!limits) return section("Who may use them", note("limits"));
    const perMember =
      limits.perMember === 0 ? "0, only members with a grant" : `${limits.perMember} at once`;
    const form = `<form data-limits class="col" novalidate><p class="sub">With 0 per member, only members with a grant get issue VMs.</p>${LIMITS.map(([key, label, min, max]) => field(`issue-vm-${key}`, key, label, String(limits![key]), min, max)).join("")}<div class="row"><button class="btn" type="submit"${off()}>Save limits</button></div></form>`;
    return section(
      "Who may use them",
      `${values([
        ["Each member", perMember],
        ["Whole workspace", `${limits.workspaceMax} at once`],
        ["Sleeping VMs", `Deleted after ${plural(limits.deleteAfterHours, "hour")}`],
      ])}${editor("issue-vm-limits-edit", "Edit limits", form)}${note("limits")}`,
    );
  };
  const spendSection = () => {
    if (!spend) return admin() ? section("Cost", note("spend")) : "";
    const { spentUsd, monthlyLimitUsd: limit, catalog } = spend;
    const share = limit > 0 ? spentUsd / limit : 1;
    const text = `${usd(spentUsd)} of ${usd(limit)} spent in ${spend.month}`;
    const bar = `<div class="col"><div class="between"><span>This month</span><span class="mono">${text}</span></div><progress class="${share >= 1 ? "full" : share >= 0.8 ? "high" : ""}" max="${limit > 0 ? limit : 1}" value="${limit > 0 ? Math.min(spentUsd, limit) : 1}" aria-label="${text}"></progress></div>`;
    const exhausted =
      share >= 1
        ? '<p class="settings-message err" data-spend-exhausted>The monthly limit is reached: no new cloud issue VMs start this month.</p>'
        : "";
    const unavailable =
      providers !== null &&
      !providers.plugins.some(({ canPlace, status }) => canPlace && status.set && !status.off)
        ? '<p class="settings-message err" data-spend-unavailable>No VM provider plugin is enabled for new cloud issue VMs.</p>'
        : "";
    const form = admin()
      ? editor(
          "issue-vm-spend-edit",
          "Edit spend",
          `<form data-spend class="col" novalidate><div class="settings-field"><label for="issue-vm-spend-limit">Monthly limit (US dollars)</label><input id="issue-vm-spend-limit" name="monthlyLimitUsd" type="number" inputmode="decimal" min="0" max="1000000" step="0.01" value="${limit}"><p class="sub">Cloud issue VMs stop starting once this month's spend reaches it. VMs on your own hosts aren't counted.</p></div><div class="row"><button class="btn" type="submit"${off()}>Save spend</button></div></form>`,
        )
      : "";
    return section(
      "Cost",
      `${unavailable}${bar}${exhausted}${form}${note("spend")}${note("plugins")}${catalog ? catalogMarkup(catalog, providers) : ""}`,
    );
  };
  const grant = (member: Member) =>
    member.grant ? `${member.grant.limit} until ${day(member.grant.endsAt)}` : "None";
  const grantsSection = () => {
    const rows = members
      .map(
        (member) =>
          `<tr><td>${esc(member.name ?? member.userId)}</td><td>${member.inUse.total}</td><td>${member.limit}</td><td>${grant(member)}</td></tr>`,
      )
      .join("");
    const table = members.length
      ? `<div class="min-w-0 overflow-x-auto [overflow-wrap:normal] [&_td]:whitespace-nowrap [&_th]:whitespace-nowrap"><table aria-label="Issue VM limits per member"><thead><tr><th scope="col">Member</th><th scope="col">In use</th><th scope="col">Limit</th><th scope="col">Grant</th></tr></thead><tbody>${rows}</tbody></table></div>`
      : "";
    if (!admin()) return section("Extra usage", `${table}${note("grants")}`);
    const granted = members.filter((member) => member.grant !== null);
    const active = granted.length
      ? `<ul class="col" aria-label="Active grants">${granted.map((member) => `<li class="between" data-grant-row="${esc(member.grant!.id)}"><span>${esc(member.name ?? member.userId)}: ${grant(member)}</span><button class="btn secondary" type="button" data-revoke="${esc(member.grant!.id)}"${off()}>Revoke</button></li>`).join("")}</ul>`
      : '<p class="sub">No grants. Every member has the default limit.</p>';
    const usage = table
      ? editor("issue-vm-members", `Usage and limits (${plural(members.length, "member")})`, table)
      : "";
    const now = Date.now();
    const open = members.filter((member) => member.grant === null);
    const option = (member: Member) =>
      `<option value="${esc(member.userId)}"${member.userId === recipient ? " selected" : ""}>${esc(member.name ?? member.userId)}</option>`;
    const form = open.length
      ? `<details id="issue-vm-grant-add"><summary class="btn">Add grant</summary><form data-grant class="col" novalidate><p class="sub">Give one member a higher limit until a date. Their grant replaces the default until it ends.</p><div class="settings-field"><label for="issue-vm-grant-member">Member</label><select id="issue-vm-grant-member" name="memberUserId">${open.map(option).join("")}</select><p class="sub">Revoke a member's grant before giving them a new one.</p></div>${field("issue-vm-grant-limit", "limit", "Issues at once", "", 1, 50)}<div class="settings-field"><label for="issue-vm-grant-ends">Ends on</label><input id="issue-vm-grant-ends" name="endsAt" type="date" min="${day(now + DAY)}" max="${day(now + 89 * DAY)}"><p class="sub">At most 90 days ahead</p></div><div class="row"><button class="btn" type="submit"${off()}>Add grant</button><button class="btn" type="button" data-grant-cancel>Cancel</button></div></form></details>`
      : "";
    return section(
      "Extra usage",
      `${active}<div class="row">${usage}${form}</div>${note("grants")}`,
    );
  };
  const deletesSection = () => {
    if (!failingDeletes.length) return "";
    const owner = (id: string) => members.find((member) => member.userId === id)?.name ?? id;
    const rows = failingDeletes
      .map(
        (row) =>
          `<li data-vm-delete-failing="${esc(row.id)}"><span class="mono">${esc(row.id)}</span> for ${esc(row.itemId)} (${esc(owner(row.memberUserId))}): ${esc(row.failure ?? "The delete failed.")}</li>`,
      )
      .join("");
    return section(
      "Failing deletes",
      `<div role="alert"><p>Paws could not delete these issue VMs and keeps retrying.</p><ul class="col" aria-label="Issue VMs Paws could not delete">${rows}</ul></div>`,
    );
  };
  const hostRow = (host: Host) => {
    const name = runners.find((runner) => runner.id === host.runnerId)?.name ?? host.runnerId;
    const size = host.settings;
    const slots = `<p data-slots="${host.runnerId}"><strong>${host.slots.slots} slots</strong>, ${REASON[host.slots.reason] ?? host.slots.reason}</p>`;
    const sizing = `<p class="sub">Each VM ${size.vmVcpus} vCPUs · ${size.vmMemoryGb} GB · ${size.vmDiskGb} GB disk. Keeps ${size.reserveVcpus} vCPUs and ${size.reserveMemoryGb} GB for the host${size.slotCap === null ? "" : `, at most ${size.slotCap} VMs`}.</p>`;
    const form = `<form data-host="${host.runnerId}" class="col" novalidate>${SIZE.map(([key, label, min, max]) => field(`vm-host-${host.runnerId}-${key}`, key, label, size[key] === null ? "" : String(size[key]), min, max)).join("")}<div class="row"><button class="btn" type="submit"${off()}>Save VM size</button></div></form>`;
    return `<div class="opts"><h3>${esc(name)}</h3>${slots}${sizing}</div>${editor(`vm-host-edit-${host.runnerId}`, `Change ${esc(name)} VM size`, form)}`;
  };
  const hostsSection = () => {
    const shown = [...hosts.values()].filter((host) => host.vmHost);
    const others = runners.filter(
      (runner) => runner.ownerUserId === viewer && hosts.get(runner.id)?.vmHost === false,
    );
    const add = others.length
      ? editor(
          "vm-host-add-open",
          "Add a VM host",
          `<form data-add-host class="row"><label class="sr-only" for="vm-host-add">Runner</label><select id="vm-host-add" name="runnerId">${others.map((runner) => `<option value="${runner.id}">${esc(runner.name)}</option>`).join("")}</select><button class="btn secondary" type="submit"${off()}>Host issue VMs on this runner</button></form>`,
        )
      : "";
    return section(
      "VM hosts",
      `${shown.length ? shown.map(hostRow).join("") : '<p class="sub">No machine hosts issue VMs yet.</p>'}${add}${note("hosts")}`,
    );
  };
  const vmSection = () =>
    admin()
      ? section(
          "Cloud providers",
          `<p class="sub">Choose and configure VM provider plugins in <a href="${routeHref({ view: "workspace", page: "runner-vms" })}">Workspace › Runner VMs</a>.</p>`,
          "vm-sizes",
        )
      : "";
  const debugSection = () =>
    debugAllowed
      ? section(
          "Test an issue VM",
          `<p class="sub">Staging only. Use a fresh disposable test issue for each verification. Check it here, then delegate it to Paws from Linear using your own account. That uses the normal issue path and may create a billable VM. Checking or refreshing status here does not start a VM.</p>
          <form data-vm-debug class="col">
            <div class="settings-field"><label for="issue-vm-test-identifier">Linear test issue</label><input id="issue-vm-test-identifier" name="identifier" type="text" placeholder="TEST-123" autocapitalize="characters" autocomplete="off" spellcheck="false" maxlength="26" value="${esc(debugIdentifier)}" required></div>
            <div class="row"><button class="btn primary" type="submit"${debugBusy ? " disabled" : ""}>${debugBusy ? "Checking…" : debugResult ? "Refresh status" : "Check test issue"}</button></div>
          </form>
          <div class="col min-w-0" aria-live="polite" aria-busy="${debugBusy}">
            ${note("debug")}
            ${debugResult ? `<p><strong>${esc(debugResult.identifier)}</strong> · ${testIssueStatus(debugResult)}</p>${debugResult.phase?.detail ? `<p class="sub">${esc(debugResult.phase.detail)}</p>` : ""}${testIssueSession(debugResult)}${testIssueLinks(debugResult)}` : ""}
          </div>`,
          "issue-vm-debug",
        )
      : "";
  const loadDebug = async () => {
    if (!engine || !admin()) return;
    const mount = debugMount;
    try {
      const response = await fetch(new URL(DEBUG_PATH, engine), {
        cache: "no-store",
        headers: { Accept: "application/json" },
      });
      if (!response.ok) return;
      const capability: { enabled?: boolean } = await response.json();
      if (mount !== debugMount || !admin()) return;
      debugAllowed = capability.enabled === true;
      paint();
    } catch (error) {
      journalCaught(error, "issue-vm-settings.debug-capability", null);
    }
  };
  const checkDebug = async (form: HTMLFormElement) => {
    if (!engine || !debugAllowed || !admin() || debugBusy) return;
    const identifier = form
      .querySelector<HTMLInputElement>("[name=identifier]")!
      .value.trim()
      .toUpperCase();
    debugIdentifier = identifier;
    debugResult = null;
    delete notes.debug;
    if (!TEST_IDENTIFIER.test(identifier)) {
      notes.debug = {
        text: "Enter a Linear test issue identifier, for example TEST-123.",
        failed: true,
      };
      paint();
      return;
    }
    const check = ++debugCheck;
    debugBusy = true;
    paint();
    try {
      const result = await request<DebugResult>(engine, DEBUG_PATH, "POST", { identifier });
      if (check === debugCheck) debugResult = result;
    } catch (error) {
      if (check === debugCheck) {
        notes.debug = { text: error instanceof Error ? error.message : "Try again.", failed: true };
      }
    } finally {
      if (check === debugCheck) {
        debugBusy = false;
        paint();
      }
    }
  };
  const editDebug = (event: Event) => {
    const input = event.target;
    if (!(input instanceof HTMLInputElement) || input.id !== "issue-vm-test-identifier") return;
    debugIdentifier = input.value;
    if (debugResult || debugBusy || notes.debug) {
      debugCheck++;
      debugResult = null;
      debugBusy = false;
      delete notes.debug;
      paint();
    }
  };
  const paint = () => {
    if (!root) return;
    renderMarkup(
      root,
      admin()
        ? `${debugSection()}${deletesSection()}${limitsSection()}${spendSection()}${grantsSection()}${hostsSection()}${vmSection()}`
        : `${deletesSection()}${spendSection()}${grantsSection()}${vmSection()}`,
    );
  };
  const attempt = async <T>(key: string, work: () => Promise<T>) => {
    try {
      return await work();
    } catch (error) {
      journalCaught(error, `issue-vm-settings.${key}`, null);
      notes[key] = { text: error instanceof Error ? error.message : "Try again.", failed: true };
      return null;
    }
  };
  const fetchMembers = async () => {
    const read = await request<{ members: Member[]; failingDeletes?: FailingDelete[] }>(
      engine!,
      "/api/settings/issue-vm/members",
    );
    members = read.members;
    failingDeletes = read.failingDeletes ?? [];
  };
  const loadMembers = () => attempt("grants", fetchMembers);
  const refreshMembers = async (done: string) => {
    try {
      await fetchMembers();
    } catch (error) {
      const reason = error instanceof Error ? error.message : "Try again.";
      throw new Error(`${done} The member list could not be reloaded: ${reason}`, {
        cause: error,
      });
    }
  };
  const loadHosts = async () => {
    const [listed, session] = await Promise.all([
      attempt("hosts", () =>
        request<{ runners: { id: string; name: string; ownerUserId?: string; status?: string }[] }>(
          engine!,
          "/api/runners",
        ),
      ),
      attempt("hosts", () => request<{ userId?: string }>(engine!, "/api/auth/session")),
    ]);
    viewer = session?.userId ?? null;
    runners = (listed?.runners ?? []).filter((runner) => runner.status !== "revoked");
    const views = await Promise.all(
      runners.map((runner) =>
        attempt("hosts", () => request<Host>(engine!, `/api/runners/${runner.id}/vm-host`)),
      ),
    );
    hosts = new Map(views.flatMap((host) => (host ? [[host.runnerId, host]] : [])));
  };
  const load = async () => {
    if (!engine) return;
    const limitsLoad = () =>
      attempt("limits", () => request<Limits>(engine!, "/api/settings/issue-vm"));
    const spendLoad = async () => {
      try {
        spend = await request<Spend>(engine!, "/api/settings/issue-vm/spend");
      } catch (error) {
        journalCaught(error, "issue-vm-settings.spend", null);
        if (admin())
          notes.spend = {
            text: error instanceof Error ? error.message : "Try again.",
            failed: true,
          };
      }
    };
    await Promise.all(
      admin()
        ? [
            limitsLoad().then((next) => (limits = next ?? limits)),
            spendLoad(),
            attempt("plugins", async () => {
              providers = await request<VmProviderStatus>(engine!, "/api/settings/vm-providers");
            }),
            loadMembers(),
            loadHosts(),
          ]
        : [spendLoad(), loadMembers()],
    );
    paint();
    if (root?.ownerDocument.location?.hash === "#vm-sizes")
      root.querySelector("#vm-sizes")?.scrollIntoView();
  };
  const run = async (key: string, done: string, work: () => Promise<unknown>) => {
    busy = true;
    delete notes[key];
    paint();
    if ((await attempt(key, work)) !== null) notes[key] = { text: done, failed: false };
    busy = false;
    paint();
  };
  const numbers = (form: HTMLFormElement) =>
    Object.fromEntries(
      [...form.querySelectorAll<HTMLInputElement>("input")].map((input) => [
        input.name,
        input.value.trim() === "" ? null : Number(input.value),
      ]),
    );
  const submit = (event: Event) => {
    const form = event.target as HTMLFormElement;
    if (form.matches("[data-vm-debug]")) {
      event.preventDefault();
      void checkDebug(form);
      return;
    }
    if (!engine || busy) return;
    event.preventDefault();
    if (form.matches("[data-limits]"))
      void run("limits", "Limits saved.", async () => {
        const body = numbers(form);
        if (Object.values(body).some((value) => value === null || Number.isNaN(value)))
          throw new Error("Enter a whole number for each limit.");
        limits = await request<Limits>(engine!, "/api/settings/issue-vm", "PUT", body);
        await refreshMembers("Limits saved.");
      });
    else if (form.matches("[data-spend]"))
      void run("spend", "Spend settings saved.", async () => {
        const input = form.querySelector<HTMLInputElement>("#issue-vm-spend-limit")!;
        const monthlyLimitUsd = Number(input.value);
        if (input.value === "" || input.validity?.badInput || !Number.isFinite(monthlyLimitUsd))
          throw new Error("Enter the monthly limit in US dollars.");
        spend = await request<Spend>(engine!, "/api/settings/issue-vm/spend", "PUT", {
          monthlyLimitUsd,
        });
      });
    else if (form.matches("[data-grant]")) {
      const member = form.querySelector<HTMLSelectElement>("select")!.value;
      const limit = form.querySelector<HTMLInputElement>("[name=limit]")!.value;
      const ends = form.querySelector<HTMLInputElement>("[name=endsAt]")!.value;
      recipient = member;
      void run("grants", "Grant added.", async () => {
        await request(engine!, "/api/settings/issue-vm/grants", "POST", {
          memberUserId: member,
          limit: limit.trim() === "" ? null : Number(limit),
          endsAt: ends === "" ? null : `${ends}T23:59:59Z`,
        });
        recipient = "";
        for (const input of root!.querySelectorAll<HTMLInputElement>("[data-grant] input"))
          input.value = "";
        closeGrant();
        await refreshMembers("Grant added.");
      });
    } else if (form.matches("[data-host]")) {
      const id = form.dataset.host!;
      void run("hosts", "VM size saved.", async () => {
        const body = numbers(form);
        if (body.slotCap === null) delete body.slotCap;
        hosts.set(id, await request<Host>(engine!, `/api/runners/${id}/vm-host`, "PUT", body));
      });
    } else if (form.matches("[data-add-host]")) {
      const id = form.querySelector<HTMLSelectElement>("select")!.value;
      void run("hosts", "Runner now hosts microVMs.", async () => {
        hosts.set(id, await request<Host>(engine!, `/api/runners/${id}/vm-host`, "PUT", {}));
      });
    }
  };
  const change = (event: Event) => {
    const target = event.target as HTMLSelectElement;
    if (target.id === "issue-vm-grant-member") recipient = target.value;
  };
  const closeGrant = () => {
    root?.querySelector("#issue-vm-grant-add")?.removeAttribute("open");
    root?.querySelector<HTMLElement>("#issue-vm-grant-add > summary")?.focus();
  };
  const click = (event: Event) => {
    const cancel = (event.target as HTMLElement).closest("[data-grant-cancel]");
    if (cancel) {
      cancel.closest("form")?.reset();
      recipient = "";
      delete notes.grants;
      closeGrant();
      paint();
    }
    const revoke = (event.target as HTMLElement).closest<HTMLElement>("[data-revoke]")?.dataset
      .revoke;
    if (!revoke || !engine || busy) return;
    void run("grants", "Grant revoked.", async () => {
      await request(engine!, `/api/settings/issue-vm/grants/${revoke}`, "DELETE");
      await refreshMembers("Grant revoked.");
    });
  };
  return {
    mount(next: HTMLElement, nextEngine: string | null) {
      if (root === next && engine === nextEngine) return;
      root?.removeEventListener("submit", submit);
      root?.removeEventListener("click", click);
      root?.removeEventListener("change", change);
      root?.removeEventListener("input", editDebug);
      root = next;
      engine = nextEngine;
      limits = null;
      spend = null;
      providers = null;
      members = [];
      failingDeletes = [];
      hosts = new Map();
      notes = {};
      debugAllowed = false;
      debugIdentifier = "";
      debugResult = null;
      debugBusy = false;
      debugCheck++;
      debugMount++;
      root.addEventListener("submit", submit);
      root.addEventListener("click", click);
      root.addEventListener("change", change);
      root.addEventListener("input", editDebug);
      paint();
      void load();
      void loadDebug();
    },
  };
}

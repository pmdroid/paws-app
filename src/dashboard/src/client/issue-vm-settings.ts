import {
  contextFacts,
  contextMeter,
  contextLink,
  contextSection,
  contextTotal,
  workspaceContext,
} from "./workspace-context";
import type { ItemState } from "../contract";
import { ISSUE_VM_DEFAULTS } from "../issue-vm-settings";
import { journalCaught } from "../journal";
import { readCsrfToken } from "./csrf";
import { clock, esc } from "./format";
import {
  recoveryNote,
  issueVmPhaseLabel,
  issueVmProviderLabel,
  type IssueVmRow,
} from "./issue-vms";
import { pluginLink } from "./plugin-requests";
import { routeHref } from "./route";
import {
  paintSettingsActions,
  settingsFacts,
  settingsNumber,
  settingsStatus,
  settingsTable,
  settingsTag,
  settingsUsage,
} from "./settings-markup";
import { settingsAreEditable } from "./settings-pages";
import { paintSaveBar } from "./settings-save-bar";
import { renderMarkup } from "./theme";
import {
  settingsChoice,
  settingsFold,
  settingsRow,
  settingsSection,
  statusGlyph,
} from "./ui/design-markup";
import type { VmPluginStatus, VmProviderStatus } from "./vm-provider-catalogue";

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
const PROVIDERS_PATH = "/api/settings/vm-providers";
const ORDER_PATH = "/api/settings/issue-vm/provider-order";
type Note = { text: string; failed: boolean };
type CatalogSize = { vcpus: number; memoryGb: number; diskGb: number; hourlyUsd: number | null };
type Spend = {
  month: string;
  spentUsd: number | null;
  monthlyLimitUsd: number;
  prices?: Record<string, number | null>;
  catalog?: {
    checkedAt: string;
    labels?: Record<string, string>;
    sizes: Record<string, CatalogSize[]>;
  };
};
type LimitField = {
  key: keyof Limits;
  label: string;
  hint: string;
  choices: number[];
  name: (value: number) => string;
  fallback: string;
};
type Change = { fields: string[]; done: string; save: () => Promise<unknown> };

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;
const asleep = (hours: number) =>
  hours % 24 === 0 ? plural(hours / 24, "day") : plural(hours, "hour");
const range = (first: number, last: number) =>
  Array.from({ length: last - first + 1 }, (_, index) => first + index);

const LIMITS: LimitField[] = [
  {
    key: "perMember",
    label: "Each member",
    hint: "How many issue VMs one member may run at once. 0 means only members with a grant get any.",
    choices: range(0, 50),
    name: (value) => (value === 0 ? "0, only with a grant" : `${value} at once`),
    fallback: `Default ${ISSUE_VM_DEFAULTS.perMember}`,
  },
  {
    key: "workspaceMax",
    label: "Whole workspace",
    hint: "Hard cap across every member, including grants.",
    choices: [...range(1, 50), 60, 70, 80, 90, 100, 150, 200, 250, 300, 350, 400, 450, 500],
    name: (value) => `${value} at once`,
    fallback: `Default ${ISSUE_VM_DEFAULTS.workspaceMax}`,
  },
  {
    key: "deleteAfterHours",
    label: "Sleeping VMs",
    hint: "Delete a VM after it has been asleep this long. Awake VMs are not deleted here.",
    choices: [...range(1, 23), ...[...range(1, 14), 21, 30, 45, 60].map((days) => days * 24)],
    name: (value) => `Deleted after ${asleep(value)}`,
    fallback: `Default ${asleep(ISSUE_VM_DEFAULTS.deleteAfterHours)}`,
  },
];
const SIZE = [
  { key: "vmVcpus", label: "CPUs per VM", unit: "vCPU", min: 1, max: 32 },
  { key: "vmMemoryGb", label: "Memory per VM", unit: "GB", min: 1, max: 128 },
  { key: "vmDiskGb", label: "Disk per VM", unit: "GB", min: 10, max: 500 },
  { key: "reserveVcpus", label: "CPUs kept for the host", unit: "vCPU", min: 0, max: 64 },
  { key: "reserveMemoryGb", label: "Memory kept for the host", unit: "GB", min: 0, max: 256 },
  { key: "slotCap", label: "Most VMs at once", unit: "optional", min: 1, max: 64 },
] as const;
const HOST_SIZES = [
  "2/4/30",
  "2/8/30",
  "4/8/30",
  "4/8/60",
  "4/16/60",
  "8/16/60",
  "8/16/100",
  "8/32/100",
  "16/32/100",
  "16/64/200",
];
const REASON: Record<string, string> = {
  cpu: "limited by vCPU",
  memory: "limited by memory",
  disk: "limited by disk",
  cap: "limited by the most VMs at once",
  unknown: "the runner has not reported its CPUs and memory yet",
};
const VM_STATES: Record<IssueVmRow["state"], [ItemState, string]> = {
  creating: ["awaiting_input", "Creating"],
  awake: ["running", "Running"],
  asleep: ["queued", "Asleep"],
  unknown: ["stopped", "Status unknown"],
  deleting: ["verifying", "Removing"],
  failed: ["needs_human", "Failed"],
};
const MEMBER_LEDE =
  "An issue VM is a machine of its own for one delegated issue. A workspace admin sets who may use them, where they run, and what they cost.";
const GRANT_FORM = "issue-vm-grant-form";
const HOST_FORM = "vm-host-add-form";
const SPEND_LIMIT = "issue-vm-spend-limit";
const NETWORK = "issue-vm-network";
const PRIVATE_NETWORKS = "issue-vm-network-private";
const PREVIEW_HOST = "issue-vm-network-preview";
const FACT: Record<string, string> = {
  join: "Last join",
  sign_in: "Sign-in",
  scopes: "Scopes",
  devices: "Devices",
  tag: "Tag owner",
  rules: "Access to Paws",
  preview: "Preview access",
  magic_dns: "MagicDNS",
  https: "HTTPS",
};
const DAY = 86_400_000;
const usd = (value: number) => `$${value.toFixed(2)}`;
const hourlyUsd = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  maximumFractionDigits: 6,
});
const perHour = (value: number) => `<strong>${hourlyUsd.format(value)}/hr</strong>`;
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const machine = (size: string) => {
  const [vcpus, memory, disk] = size.split("/");
  return `${vcpus} vCPU / ${memory} GB / ${disk} GB disk`;
};
const catalogSize = ({ vcpus, memoryGb, diskGb }: CatalogSize) =>
  machine(`${vcpus}/${memoryGb}/${diskGb}`);
const hostField = (id: string, key: string) => `vm-host-${id}-${key}`;
const list = (items: string) => `<div class="settings-lines">${items}</div>`;
const networkName = (id: string) => id.charAt(0).toUpperCase() + id.slice(1);

function monthName(month: string) {
  const date = new Date(`${month}-01T00:00:00Z`);
  return Number.isNaN(date.getTime())
    ? month
    : date.toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
}

function since(ms: number) {
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  if (minutes < 60) return `${minutes}m`;
  return minutes < 2880 ? `${Math.floor(minutes / 60)}h` : `${Math.floor(minutes / 1440)}d`;
}

function usualSize({ catalog, prices }: Spend, provider: string) {
  return catalog?.sizes[provider]?.find((size) => size.hourlyUsd === prices?.[provider]);
}

function providerState({ installed, canPlace, status }: VmPluginStatus): string {
  if (installed === false) return settingsStatus("attention", "Plugin not installed");
  if (!status.set) return settingsStatus("off", "Not connected");
  if (!canPlace) return settingsStatus("off", "Can't make issue VMs");
  if (status.off) return settingsStatus("off", "Off for new VMs");
  if (status.check?.state === "rejected") return settingsStatus("bad", "Key rejected");
  if (status.check?.state === "unreachable") return settingsStatus("bad", "Can't be reached");
  return settingsStatus("ok", "On for new VMs");
}

function vmRow(vm: IssueVmRow, now: number) {
  const [glyph, name] =
    vm.installed === false
      ? (["needs_human", "Plugin not installed"] as const)
      : VM_STATES[vm.state];
  const label =
    vm.installed === false || vm.phase === undefined ? name : issueVmPhaseLabel(vm.phase);
  const href = esc(routeHref({ view: "issues", id: vm.identifier }));
  const failure =
    vm.installed === false
      ? recoveryNote(vm)
      : vm.state === "failed"
        ? (vm.detail ?? vm.failure?.split(/\r?\n/, 1)[0])
        : null;
  return {
    cells: [
      `<span title="${esc(label)}">${statusGlyph({ state: glyph, label, glyphOnly: true })}</span>`,
      `<a href="${href}" data-issue-link>${esc(vm.identifier)}</a>`,
      `<span title="${esc(vm.title)}">${esc(vm.title)}</span>${failure ? `<small title="${esc(failure)}">${esc(failure)}</small>` : ""}`,
      esc(vm.hostRunnerName ?? issueVmProviderLabel(vm)),
      vm.spec ? `${vm.spec.vcpus} vCPU / ${vm.spec.memoryGb} GB` : "Not known",
      since(now - vm.stateSince),
    ],
  };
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

export function createIssueVmSettings() {
  let root: HTMLElement | undefined;
  let engine: string | null = null;
  let loaded = false;
  let limits: Partial<Limits> | null = null;
  let spend: Spend | null = null;
  let order: string[] = [];
  let providers: VmProviderStatus | null = null;
  let vms: IssueVmRow[] | null = null;
  let members: Member[] = [];
  let failingDeletes: FailingDelete[] = [];
  let runners: { id: string; name: string; ownerUserId?: string }[] = [];
  let viewer: string | null = null;
  let hosts = new Map<string, Host>();
  let notes: Record<string, Note> = {};
  let busy: string | null = null;
  let error: string | null = null;
  let saved: string | null = null;
  let recipient = "";
  let draft = new Map<string, string>();

  const admin = () => settingsAreEditable();
  const off = () => (busy ? " disabled" : "");
  const hostName = (id: string) => runners.find((runner) => runner.id === id)?.name ?? id;
  const note = (key: string) => {
    const entry = notes[key];
    if (!entry) return "";
    return entry.failed
      ? `<div role="alert" data-note="${key}">${settingsStatus("bad", entry.text)}</div>`
      : `<p class="settings-unit" role="status" data-note="${key}">${esc(entry.text)}</p>`;
  };
  const shown = (id: string, value: string) => draft.get(id) ?? value;
  const defaulted = (id: string, control: string, fallback: string) =>
    `<div class="settings-defaulted">${control}<span class="settings-unit" id="${id}-default">${fallback}</span></div>`;

  const limitId = (key: string) => `issue-vm-${key}`;
  const limitsSection = () => {
    const rows = LIMITS.flatMap(({ key, label, hint, choices, name, fallback }) => {
      const value = limits?.[key];
      if (value === undefined) return [];
      if (!admin())
        return [
          settingsRow(
            {
              label,
              hint:
                key === "perMember" ? "How many issue VMs one member may run at once." : undefined,
            },
            name(value),
          ),
        ];
      const id = limitId(key);
      const selected = Number(shown(id, String(value)));
      const options = [...new Set([...choices, value, selected])]
        .sort((a, b) => a - b)
        .map(
          (choice) =>
            `<option value="${choice}"${choice === selected ? " selected" : ""}>${name(choice)}</option>`,
        )
        .join("");
      const select = `<select id="${id}" name="${key}" data-saved="${value}" aria-describedby="${id}-hint ${id}-default">${options}</select>`;
      return [settingsRow({ label, controlId: id, hint }, defaulted(id, select, fallback))];
    });
    const own = admin() ? undefined : members[0];
    if (own?.grant)
      rows.push(
        settingsRow(
          { label: "Your grant", hint: "Replaces the limit for each member until it ends." },
          `${own.grant.limit} at once until ${day(own.grant.endsAt)}`,
        ),
      );
    if (notes.limits) rows.push(settingsRow({ label: "Limits" }, note("limits")));
    return rows.length ? `${settingsSection("Who may use them")}${rows.join("")}` : "";
  };

  const providerName = (id: string) =>
    providers?.plugins.find((plugin) => plugin.id === id)?.label ??
    spend?.catalog?.labels?.[id] ??
    id;
  const providerNames = (): [string, string][] =>
    (providers?.plugins.map(({ id }) => id) ?? Object.keys(spend?.catalog?.sizes ?? {})).map(
      (id) => [id, providerName(id)],
    );
  const placeable = (id: string) =>
    providers?.plugins.some(
      (plugin) => plugin.id === id && plugin.canPlace && plugin.status.set && !plugin.status.off,
    ) ?? false;
  const pricesRow = ({ catalog, prices }: Spend) => {
    if (!catalog) return "";
    const rows = providerNames().flatMap(([id, label]) =>
      (catalog.sizes[id] ?? []).map((size) => ({
        attributes: `data-price="${esc(id)}"`,
        cells: [
          esc(label),
          String(size.vcpus),
          `${size.memoryGb} GB`,
          `${size.diskGb} GB`,
          size.hourlyUsd === null ? "Unknown" : hourlyUsd.format(size.hourlyUsd),
        ],
      })),
    );
    // Why: Paws still places VMs with a provider that lists no sizes, so a missing row would read as a provider left out.
    const unlisted = providerNames()
      .filter(([id]) => placeable(id) && !catalog.sizes[id]?.length)
      .map(([id, label]) =>
        settingsRow({ label }, `<p data-no-sizes="${esc(id)}">Sizes not listed</p>`),
      )
      .join("");
    const usual = providerNames().flatMap(([id, label]) => {
      const price = prices?.[id];
      return typeof price === "number"
        ? [`<p>${esc(label)}</p><p data-usual-price="${esc(id)}">${perHour(price)}</p>`]
        : [];
    });
    const hint = admin()
      ? "What the ledger charges for cloud issue VMs of the usual size."
      : undefined;
    const hourly = usual.length
      ? settingsRow({ label: "Hourly prices", hint }, usual.map(list).join(""))
      : "";
    if (rows.length === 0) return `${hourly}${unlisted}`;
    return `${hourly}${settingsFold(
      {
        id: "issue-vm-prices",
        label: "All sizes and prices",
        value: `${plural(rows.length, "size")}, checked ${catalog.checkedAt}`,
      },
      settingsTable({
        label: "Issue VM hourly prices",
        columns: [
          { label: "Provider" },
          { label: "vCPU", end: true },
          { label: "Memory", end: true },
          { label: "Disk", end: true },
          { label: "USD per hour", end: true },
        ],
        rows,
        empty: "",
      }),
    )}${unlisted}`;
  };
  const spendSection = () => {
    if (!spend)
      return notes.spend
        ? `${settingsSection("Cost")}${settingsRow({ label: "This month" }, note("spend"))}`
        : "";
    const { spentUsd, monthlyLimitUsd: limit, month } = spend;
    const exhausted =
      spentUsd === null
        ? `<div role="alert" data-spend-unknown>${settingsStatus("attention", "Some VM costs are unknown. New cloud issue VMs are on hold until Paws can check the monthly limit.")}</div>`
        : spentUsd >= limit
          ? `<div role="alert" data-spend-exhausted>${settingsStatus("bad", "The monthly limit is reached: no new cloud issue VMs start this month.")}</div>`
          : "";
    const unavailable =
      providers !== null &&
      !providers.plugins.some(({ canPlace, status }) => canPlace && status.set && !status.off)
        ? `<div data-spend-unavailable>${settingsStatus("attention", "No VM provider plugin is enabled for new cloud issue VMs.")}</div>`
        : "";
    const usage =
      spentUsd === null
        ? `<p>Unknown spend against a ${usd(limit)} limit</p>`
        : settingsUsage({
            label: monthName(month),
            value: `${usd(spentUsd)} of ${usd(limit)}`,
            used: limit > 0 ? spentUsd : 1,
            limit: limit > 0 ? limit : 1,
          });
    const field = admin()
      ? settingsRow(
          {
            label: "Monthly limit",
            controlId: SPEND_LIMIT,
            hint: "Paws holds new cloud issue VMs when spend reaches this. VMs on your own hosts aren't counted.",
          },
          defaulted(
            SPEND_LIMIT,
            `<div class="settings-number"><input id="${SPEND_LIMIT}" name="monthlyLimitUsd" type="number" inputmode="decimal" min="0" max="1000000" step="0.01" required value="${esc(shown(SPEND_LIMIT, limit.toFixed(2)))}" data-saved="${limit.toFixed(2)}" aria-describedby="${SPEND_LIMIT}-hint ${SPEND_LIMIT}-default"><span class="settings-unit">USD / month</span></div>`,
            `Default ${ISSUE_VM_DEFAULTS.monthlyLimitUsd}`,
          ),
        )
      : "";
    return `${settingsSection("Cost")}${settingsRow(
      {
        label: "This month",
        hint: `Spend from the VM cost ledger for ${month}${admin() ? ", against the monthly limit" : ""}.`,
      },
      `${usage}${exhausted}${unavailable}`,
    )}${field}${pricesRow(spend)}`;
  };

  const vmsSection = () => {
    if (vms === null && !notes.vms) return "";
    const table =
      vms === null
        ? note("vms")
        : settingsTable({
            label: "Live and recent issue VMs",
            columns: [
              { label: "State", hidden: true },
              { label: "Issue" },
              { label: "Title" },
              { label: "Where" },
              { label: "Size" },
              { label: "Since", end: true },
            ],
            rows: vms.map((vm) => vmRow(vm, Date.now())),
            empty: "No issue VMs right now.",
          });
    return `${settingsSection(admin() ? "Issue VMs in use" : "Your issue VMs")}${settingsRow(
      {
        label: "Live and recent",
        hint: admin()
          ? "Every issue VM still creating, awake, or asleep, plus failures from the last day. Members only see their own."
          : "Members only see their own issue VMs.",
      },
      `<div class="settings-vm-list">${table}</div>`,
    )}`;
  };

  const grantText = (grant: Grant | null) =>
    grant ? `${grant.limit} until ${day(grant.endsAt)}` : "None";
  const memberName = (member: Member) => esc(member.name ?? member.userId);
  const grantForm = () => {
    const open = members.filter((member) => member.grant === null);
    if (open.length === 0) return "";
    const now = Date.now();
    const options = open
      .map(
        (member) =>
          `<option value="${esc(member.userId)}"${member.userId === recipient ? " selected" : ""}>${memberName(member)}</option>`,
      )
      .join("");
    return `<details id="issue-vm-grant-add"><summary class="btn compact">Add grant</summary><div class="settings-vm-fields">
      <div><label for="issue-vm-grant-member">Member</label><select id="issue-vm-grant-member" name="memberUserId" form="${GRANT_FORM}">${options}</select><p class="ds-hint">Revoke a member's grant before giving them a new one.</p></div>
      <div><label for="issue-vm-grant-limit">Issue VMs at once</label><input id="issue-vm-grant-limit" name="limit" form="${GRANT_FORM}" type="number" inputmode="numeric" min="1" max="50" value=""><p class="ds-hint">1 to 50</p></div>
      <div><label for="issue-vm-grant-ends">Ends on</label><input id="issue-vm-grant-ends" name="endsAt" form="${GRANT_FORM}" type="date" min="${day(now + DAY)}" max="${day(now + 89 * DAY)}"><p class="ds-hint">At most 90 days ahead</p></div>
      <div class="settings-buttons"><button class="btn compact" type="submit" form="${GRANT_FORM}"${off()}>Give grant</button><button class="btn compact" data-variant="ghost" type="button" data-grant-cancel>Cancel</button></div>
    </div></details>`;
  };
  const grantsSection = () => {
    if (!admin()) return "";
    const granted = members.filter((member) => member.grant !== null);
    const busiest = members
      .filter((member) => member.inUse.total > 0)
      .sort((a, b) => b.inUse.total - a.inUse.total)[0];
    const using = busiest
      ? ` ${memberName(busiest)} is using ${busiest.inUse.total} of ${busiest.limit}.`
      : "";
    const active = granted.length
      ? `<ul class="settings-grants" aria-label="Active grants">${granted.map((member) => `<li data-grant-row="${esc(member.grant!.id)}"><span>${memberName(member)}: ${grantText(member.grant)}</span><button class="btn compact" type="button" data-revoke="${esc(member.grant!.id)}" aria-label="Revoke ${memberName(member)}'s grant"${off()}>Revoke</button></li>`).join("")}</ul>`
      : members.length
        ? `<p class="settings-unit">No grants. Every member has the default limit.${using}</p>`
        : "";
    const usage = members.length
      ? settingsFold(
          {
            id: "issue-vm-members",
            label: "Usage and limits",
            value: plural(members.length, "member"),
          },
          settingsTable({
            label: "Issue VM limits per member",
            columns: [
              { label: "Member" },
              { label: "In use", end: true },
              { label: "Limit", end: true },
              { label: "Grant" },
            ],
            rows: members.map((member) => ({
              cells: [
                memberName(member),
                String(member.inUse.total),
                String(member.limit),
                grantText(member.grant),
              ],
            })),
            empty: "",
          }),
        )
      : "";
    return `${settingsSection("Extra usage")}${settingsRow(
      {
        label: "Grants",
        hint: "Give one member a higher limit until a date. A grant replaces the default until it ends.",
      },
      `${active}${grantForm()}${note("grants")}`,
    )}${usage}`;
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
    return `${settingsSection("Failing deletes")}${settingsRow(
      { label: "Not deleted" },
      `<div role="alert">${settingsStatus("bad", "Paws could not delete these issue VMs and keeps retrying.")}<ul class="settings-lines" aria-label="Issue VMs Paws could not delete">${rows}</ul></div>`,
    )}`;
  };

  const hostValue = (host: Host, key: string) => {
    const value = host.settings[key];
    return value === null || value === undefined ? "" : String(value);
  };
  const vmSize = (value: (key: string) => string) =>
    [value("vmVcpus"), value("vmMemoryGb"), value("vmDiskGb")].join("/");
  const hostRow = (host: Host) => {
    const id = host.runnerId;
    const size = host.settings;
    const current = vmSize((key) => hostValue(host, key));
    const chosen = vmSize((key) => shown(hostField(id, key), hostValue(host, key)));
    const sizes = [...new Set([current, ...HOST_SIZES])].sort((a, b) => {
      const [x, y] = [a.split("/").map(Number), b.split("/").map(Number)];
      return x[0]! - y[0]! || x[1]! - y[1]! || x[2]! - y[2]!;
    });
    const known = sizes.includes(chosen);
    const options = sizes
      .map(
        (value) =>
          `<option value="${value}"${value === chosen ? " selected" : ""}>${machine(value)}</option>`,
      )
      .join("");
    const fields = SIZE.map(({ key, label, unit, min, max }) => {
      const field = hostField(id, key);
      return `<div data-saved-field="${esc(hostValue(host, key))}"><label for="${field}">${label}</label>${settingsNumber(
        {
          id: field,
          name: field,
          value: shown(field, hostValue(host, key)),
          unit,
          min,
          max,
          step: 1,
          required: key !== "slotCap",
        },
      )}</div>`;
    }).join("");
    return settingsRow(
      {
        label: hostName(id),
        controlId: `vm-host-size-${id}`,
        hint: "A Linux runner shared as a workspace host. This size sets its slots, and the disk of VMs whose repository asks for none. Reserves stay free for the host itself.",
      },
      `<div class="settings-lines"><p data-slots="${id}">${plural(host.slots.slots, "slot")}, ${REASON[host.slots.reason] ?? esc(host.slots.reason)} · each VM ${machine(current)}</p></div>
      <p class="settings-unit">Keeps ${plural(size.reserveVcpus ?? 0, "vCPU")} and ${size.reserveMemoryGb} GB for the host${size.slotCap ? `, at most ${plural(size.slotCap, "VM")}` : ""}.</p>
      <select id="vm-host-size-${id}" data-host-size="${id}">${options}<option value="custom"${known ? "" : " selected"}>Custom size</option></select>
      <details id="vm-host-edit-${id}"><summary>Custom size, reserves and most VMs</summary><div class="settings-vm-fields settings-vm-pairs">${fields}</div></details>`,
    );
  };
  const hostsSection = () => {
    if (!admin()) return "";
    const shownHosts = [...hosts.values()].filter((host) => host.vmHost);
    const others = runners.filter(
      (runner) => runner.ownerUserId === viewer && hosts.get(runner.id)?.vmHost === false,
    );
    const add = others.length
      ? `<details id="vm-host-add-open"><summary class="btn compact">Turn into a VM host</summary><p class="muted">KVM: not known. Check /dev/kvm before converting an idle runner. Without KVM, use a cloud provider for issue VMs.</p><div class="settings-vm-fields"><div><label for="vm-host-add">Runner</label><select id="vm-host-add" name="runnerId" form="${HOST_FORM}">${others.map((runner) => `<option value="${esc(runner.id)}">${esc(runner.name)}</option>`).join("")}</select></div><div class="settings-buttons"><button class="btn compact" type="submit" form="${HOST_FORM}"${off()}>Host issue VMs on this runner</button></div></div></details>`
      : "";
    const none = shownHosts.length
      ? ""
      : '<p class="settings-unit">No machine hosts issue VMs yet.</p>';
    const more = `${none}${add}${note("hosts")}`;
    return `${settingsSection("VM hosts")}${shownHosts.map(hostRow).join("")}${
      more
        ? settingsRow(
            {
              label: shownHosts.length ? "Another host" : "Hosts",
              hint: "Run issue VMs on one of your own idle Linux runners.",
            },
            more,
          )
        : ""
    }`;
  };

  const vmSizeLines = (id: string, label = "") => {
    const size = spend && usualSize(spend, id);
    return size && size.hourlyUsd !== null
      ? `<p>${label ? `${esc(label)} ` : ""}${catalogSize(size)}</p><p>${perHour(size.hourlyUsd)}</p>`
      : "";
  };
  const orderRow = () => {
    const rows = order.map((provider, index) => {
      const name = esc(providerName(provider));
      const move = (direction: string, offset: number) =>
        `<button class="btn compact" data-variant="ghost" type="button" data-move="${offset}" data-index="${index}" aria-label="Move ${name} ${direction}"${off()}>Move ${direction}</button>`;
      const actions = admin()
        ? `<span class="settings-buttons">${index ? move("up", -1) : ""}${index < order.length - 1 ? move("down", 1) : ""}</span>`
        : "";
      return `<li><span>${index + 1}. ${name}</span>${actions}</li>`;
    });
    return settingsRow(
      {
        label: "Placement order",
        hint:
          "After checking VM hosts, Paws tries available providers in this order for new issue VMs." +
          (admin() ? " Changes apply immediately." : ""),
      },
      `<ol class="settings-grants" aria-label="Cloud provider order">${rows.join("")}</ol>${note("order")}`,
    );
  };
  const providerControls = (plugin: VmPluginStatus) => {
    const { id, installed, canPlace, managed, status } = plugin;
    if (installed === false) return "";
    const problem =
      status.check?.state === "rejected" || status.check?.state === "unreachable"
        ? `<p class="ds-hint" role="alert">${esc(status.check.message)}</p>`
        : "";
    const reason = plugin.note ? `<p class="ds-hint">${esc(plugin.note)}</p>` : "";
    const hint = `issue-vm-off-${id}`;
    const toggle =
      canPlace && status.set && !managed
        ? settingsChoice({
            kind: "toggle",
            id: `issue-vm-on-${id}`,
            name: `on-${id}`,
            label: "Make new VMs here",
            "aria-describedby": status.off ? hint : undefined,
            defaultChecked: !status.off,
            ...{ "data-provider-on": id },
          })
        : "";
    const cleanup =
      toggle && status.off
        ? `<p class="ds-hint" id="${esc(hint)}">Paws still cleans up the VMs it already made here.</p>`
        : "";
    return `${problem}${reason}${toggle}${cleanup}${note(`provider-${id}`)}<p>${pluginLink({ id: `vm-provider:${id}`, label: plugin.label })}</p>`;
  };
  const networkSection = () => {
    const net = providers?.network;
    if (!net) return "";
    const { direct, network } = net.settings;
    const facts: [string, string][] = [];
    if (!net.check.ok) facts.push(["Addresses", esc(net.check.detail)]);
    if (net.reach) {
      const reached = net.reach.ok ? "reached Paws" : "could not reach Paws";
      const at = clock(new Date(net.reach.at).toISOString());
      facts.push(["Last VM check", esc(`${net.reach.vm} ${reached} · ${at}`)]);
    }
    if (net.preview) {
      const at = clock(new Date(net.preview.at).toISOString());
      facts.push(["Last preview", esc(`${net.preview.url} · ${at}`)]);
    }
    if (net.setup)
      facts.push(
        ["Setup", esc(net.setup.message)],
        ...net.setup.facts.map(({ name, text }): [string, string] => [
          FACT[name] ?? name,
          esc(text),
        ]),
      );
    const chosen = shown(NETWORK, network);
    const options = net.choices
      .map(
        (id) =>
          `<option value="${esc(id)}"${id === chosen ? " selected" : ""}>${esc(networkName(id))}</option>`,
      )
      .join("");
    const ranges = direct.private.join(", ");
    const preview = direct.preview_host ?? "";
    const page =
      net.active === "direct"
        ? ""
        : `<p>${pluginLink({ id: `network:${net.active}`, label: networkName(net.active) })}</p>`;
    return `${settingsSection("Network")}${settingsRow(
      {
        label: "Network",
        controlId: NETWORK,
        hint: "How issue VMs reach Paws. Restart Paws after changing it.",
      },
      `<select id="${NETWORK}" name="network" data-saved="${esc(network)}" aria-describedby="${NETWORK}-hint">${options}</select>${page}${facts.length ? settingsFacts(facts) : ""}`,
    )}${settingsRow(
      {
        label: "Private networks",
        controlId: PRIVATE_NETWORKS,
        hint: "Separate CIDRs and host suffixes with commas. Local sign-in gives devices on these networks owner access over HTTPS.",
      },
      `<input id="${PRIVATE_NETWORKS}" name="private" value="${esc(shown(PRIVATE_NETWORKS, ranges))}" data-saved="${esc(ranges)}" placeholder="10.8.0.0/24, *.wg.internal" aria-describedby="${PRIVATE_NETWORKS}-hint">`,
    )}${settingsRow(
      {
        label: "Preview host",
        controlId: PREVIEW_HOST,
        hint: "The host name in links to a live preview. Empty uses the runner's address.",
      },
      `<input id="${PREVIEW_HOST}" name="preview_host" value="${esc(shown(PREVIEW_HOST, preview))}" data-saved="${esc(preview)}" placeholder="Runner address" aria-describedby="${PREVIEW_HOST}-hint">`,
    )}`;
  };
  const providersSection = () => {
    const rows = (providers?.plugins ?? []).map((plugin) => {
      const lines = plugin.installed === false ? "" : vmSizeLines(plugin.id);
      return settingsRow(
        {
          label: plugin.label,
          hint:
            plugin.installed === false
              ? "Reinstall the plugin to manage existing VMs. Its key and settings are kept."
              : lines
                ? `Usual size for issue VMs on ${plugin.label}. Paws picks the smallest one that fits the repository.`
                : `Issue VMs on ${plugin.label}.`,
        },
        `<div data-vm-provider="${esc(plugin.id)}">${providerState(plugin)}${lines ? list(lines) : ""}${providerControls(plugin)}</div>`,
      );
    });
    return `<section id="vm-sizes" class="scroll-mt-28">${settingsSection("Cloud providers")}${orderRow()}${rows.join("")}${notes.plugins ? settingsRow({ label: "Providers" }, note("plugins")) : ""}</section>`;
  };
  const memberSizesSection = () => {
    const lines = providerNames().map(([id, label]) => vmSizeLines(id, label));
    if (!lines.some(Boolean)) return "";
    return `${settingsSection("VM sizes")}${settingsRow(
      {
        label: "Workspace defaults",
        hint: "What a cloud issue VM gets unless its repository asks for more. A repository cap or pin can tighten or fix the size for that repository.",
      },
      lines.filter(Boolean).map(list).join(""),
    )}`;
  };

  const editable = () =>
    limits !== null || spend !== null || hosts.size > 0 || providers?.network !== undefined;
  const fields = () =>
    [...(root?.querySelectorAll<HTMLInputElement | HTMLSelectElement>("[data-saved]") ?? [])]
      .map((field) => [field, field.dataset.saved!] as const)
      .concat(
        [...(root?.querySelectorAll<HTMLElement>("[data-saved-field]") ?? [])].map((wrap) => [
          wrap.querySelector("input")!,
          wrap.dataset.savedField!,
        ]),
      );
  const collect = () => {
    for (const [field, value] of fields())
      if (field.value === value) draft.delete(field.id);
      else draft.set(field.id, field.value);
  };
  const paint = () => {
    if (!root?.isConnected) return;
    if (!loaded) {
      renderMarkup(root, '<p class="settings-empty" role="status">Loading issue VM settings…</p>');
      return;
    }
    const allowance =
      spend?.spentUsd != null
        ? contextTotal(usd(spend.spentUsd), "of " + usd(spend.monthlyLimitUsd)) +
          contextMeter("Month to date", spend.spentUsd, spend.monthlyLimitUsd)
        : "";
    const capacity = limits
      ? contextFacts([
          ["Workspace maximum", limits.workspaceMax ?? "—"],
          ["Per member", limits.perMember ?? "—"],
        ])
      : "";
    workspaceContext(
      root,
      contextSection(
        "VM allowance",
        allowance + capacity + (admin() ? contextLink("View costs", { view: "costs" }) : ""),
      ),
    );
    const intro = `${deletesSection()}${limitsSection()}${spendSection()}${vmsSection()}`;
    if (!admin()) {
      paintSettingsActions(settingsTag("View only"));
      const lede = document.querySelector(".settings-lede");
      if (lede) lede.textContent = MEMBER_LEDE;
      renderMarkup(
        root,
        `<div>${intro}${settingsSection("Cloud providers")}${orderRow()}${memberSizesSection()}</div>`,
      );
      return;
    }
    renderMarkup(
      root,
      `<form id="issue-vm-settings-form">${intro}${grantsSection()}${hostsSection()}${providersSection()}${networkSection()}</form><form id="${GRANT_FORM}" data-grant novalidate></form><form id="${HOST_FORM}" data-add-host></form>`,
    );
    paintSaveBar("issue-vm", editable() ? { busy, error, saved } : null);
  };
  const repaint = () => {
    collect();
    paint();
  };

  const attempt = async <T>(key: string, work: () => Promise<T>) => {
    try {
      return await work();
    } catch (caught) {
      journalCaught(caught, `issue-vm-settings.${key}`, null);
      notes[key] = { text: caught instanceof Error ? caught.message : "Try again.", failed: true };
      return null;
    }
  };
  const fetchMembers = async () => {
    const read = await request<{
      members: Member[];
      failingDeletes?: FailingDelete[];
      defaultLimit?: number;
      workspaceMax?: number;
      deleteAfterHours?: number;
    }>(engine!, "/api/settings/issue-vm/members");
    members = read.members;
    failingDeletes = read.failingDeletes ?? [];
    if (!admin())
      limits = {
        perMember: read.defaultLimit,
        workspaceMax: read.workspaceMax,
        deleteAfterHours: read.deleteAfterHours,
      };
  };
  const refreshMembers = async (done: string) => {
    try {
      await fetchMembers();
    } catch (caught) {
      const reason = caught instanceof Error ? caught.message : "Try again.";
      throw new Error(`${done} The member list could not be reloaded: ${reason}`, {
        cause: caught,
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
  const loadVms = () =>
    attempt("vms", async () => {
      vms = (await request<{ vms: IssueVmRow[] }>(engine!, "/api/runners/issue-vms")).vms;
    });
  const load = async () => {
    if (!engine) return;
    const spendLoad = async () => {
      try {
        spend = await request<Spend>(engine!, "/api/settings/issue-vm/spend");
      } catch (caught) {
        journalCaught(caught, "issue-vm-settings.spend", null);
        if (admin())
          notes.spend = {
            text: caught instanceof Error ? caught.message : "Try again.",
            failed: true,
          };
      }
    };
    await Promise.all([
      spendLoad(),
      attempt("order", async () => {
        order = await request<string[]>(engine!, ORDER_PATH);
      }),
      loadVms(),
      attempt(admin() ? "grants" : "limits", fetchMembers),
      ...(admin()
        ? [
            attempt("limits", async () => {
              limits = await request<Limits>(engine!, "/api/settings/issue-vm");
            }),
            attempt("plugins", async () => {
              providers = await request<VmProviderStatus>(engine!, PROVIDERS_PATH);
            }),
            loadHosts(),
          ]
        : []),
    ]);
    loaded = true;
    paint();
  };

  const run = async (key: string, done: string, work: () => Promise<unknown>) => {
    busy = "Working…";
    delete notes[key];
    repaint();
    if ((await attempt(key, work)) !== null) notes[key] = { text: done, failed: false };
    busy = null;
    repaint();
  };

  const changes = (): Change[] => {
    const value = (id: string) => root!.querySelector<HTMLInputElement>(`[id="${id}"]`)!.value;
    const changed = (ids: string[]) => ids.some((id) => draft.has(id));
    const found: Change[] = [];
    const limitIds = LIMITS.map(({ key }) => limitId(key));
    if (changed(limitIds)) {
      const body = Object.fromEntries(LIMITS.map(({ key }) => [key, Number(value(limitId(key)))]));
      found.push({
        fields: limitIds,
        done: "Limits saved.",
        save: async () => {
          limits = await request<Limits>(engine!, "/api/settings/issue-vm", "PUT", body);
          await refreshMembers("Limits saved.");
        },
      });
    }
    if (changed([SPEND_LIMIT])) {
      const input = root!.querySelector<HTMLInputElement>(`#${SPEND_LIMIT}`)!;
      const monthlyLimitUsd = Number(input.value);
      if (input.value === "" || input.validity?.badInput || !Number.isFinite(monthlyLimitUsd))
        throw new Error("Enter the monthly limit in US dollars.");
      found.push({
        fields: [SPEND_LIMIT],
        done: "Monthly limit saved.",
        save: async () => {
          spend = await request<Spend>(engine!, "/api/settings/issue-vm/spend", "PUT", {
            monthlyLimitUsd,
          });
        },
      });
    }
    const networkIds = [NETWORK, PRIVATE_NETWORKS, PREVIEW_HOST];
    if (changed(networkIds)) {
      const body = {
        network: value(NETWORK),
        direct: {
          private: value(PRIVATE_NETWORKS)
            .split(",")
            .map((entry) => entry.trim())
            .filter(Boolean),
          preview_host: value(PREVIEW_HOST).trim() || null,
        },
      };
      found.push({
        fields: networkIds,
        done: "Network saved. Restart Paws to apply it.",
        save: async () => {
          providers = await request<VmProviderStatus>(engine!, PROVIDERS_PATH, "PUT", body);
        },
      });
    }
    for (const { runnerId: id, vmHost } of hosts.values()) {
      const ids = SIZE.map(({ key }) => hostField(id, key));
      if (!vmHost || !changed(ids)) continue;
      const body: Record<string, number> = {};
      for (const { key, label, min, max } of SIZE) {
        const text = value(hostField(id, key)).trim();
        if (key === "slotCap" && text === "") continue;
        const number = Number(text);
        if (text === "" || !Number.isInteger(number) || number < min || number > max)
          throw new Error(
            `${label} on ${hostName(id)} must be a whole number from ${min} to ${max}.`,
          );
        body[key] = number;
      }
      found.push({
        fields: ids,
        done: `${hostName(id)} saved.`,
        save: async () => {
          hosts.set(id, await request<Host>(engine!, `/api/runners/${id}/vm-host`, "PUT", body));
        },
      });
    }
    return found;
  };
  const save = async () => {
    collect();
    error = null;
    saved = null;
    const sent = new Map(draft);
    const done: Change[] = [];
    try {
      const pending = changes();
      busy = "Saving issue VM settings…";
      paint();
      for (const change of pending) {
        await change.save();
        done.push(change);
      }
      saved = !pending.length
        ? "Nothing to save."
        : pending.some((change) => change.fields.includes(NETWORK))
          ? "Issue VM settings saved. Restart Paws to apply the network."
          : "Issue VM settings saved.";
    } catch (caught) {
      journalCaught(caught, "issue-vm-settings.save", null);
      error = [
        ...done.map((change) => change.done),
        caught instanceof Error ? caught.message : "Try again.",
      ].join(" ");
    }
    collect();
    for (const id of done.flatMap((change) => change.fields))
      if (draft.get(id) === sent.get(id)) draft.delete(id);
    busy = null;
    paint();
  };

  const submit = (event: Event) => {
    const form = event.target as HTMLFormElement;
    event.preventDefault();
    if (!engine || busy) return;
    const input = (id: string) => root!.querySelector<HTMLInputElement>(`#${id}`)!;
    if (form.id === "issue-vm-settings-form") void save();
    else if (form.matches("[data-grant]")) {
      const limit = input("issue-vm-grant-limit").value.trim();
      const ends = input("issue-vm-grant-ends").value;
      recipient = input("issue-vm-grant-member").value;
      const body = {
        memberUserId: recipient,
        limit: limit === "" ? null : Number(limit),
        endsAt: ends === "" ? null : `${ends}T23:59:59Z`,
      };
      void run("grants", "Grant added.", async () => {
        await request(engine!, "/api/settings/issue-vm/grants", "POST", body);
        clearGrant();
        await refreshMembers("Grant added.");
      });
    } else if (form.matches("[data-add-host]")) {
      const id = input("vm-host-add").value;
      void run("hosts", "Runner now hosts microVMs.", async () => {
        hosts.set(id, await request<Host>(engine!, `/api/runners/${id}/vm-host`, "PUT", {}));
      });
    }
  };
  const reset = (event: Event) => {
    if ((event.target as HTMLElement).id !== "issue-vm-settings-form") return;
    event.preventDefault();
    if (busy) return;
    for (const [field] of fields())
      if (field.tagName === "INPUT") field.value = (field as HTMLInputElement).defaultValue;
    draft = new Map();
    error = null;
    saved = null;
    paint();
  };
  const switchProvider = (input: HTMLInputElement, provider: string) => {
    const turnOff = !input.checked;
    if (!engine || busy) {
      input.checked = turnOff;
      return;
    }
    const name = providerName(provider);
    void run(
      `provider-${provider}`,
      `${name} is ${turnOff ? "off" : "on"} for new VMs.`,
      async () => {
        try {
          providers = await request<VmProviderStatus>(engine!, PROVIDERS_PATH, "PUT", {
            provider,
            off: turnOff,
          });
        } catch (caught) {
          input.checked = turnOff;
          throw caught;
        }
      },
    );
  };
  const change = (event: Event) => {
    const target = event.target as HTMLSelectElement;
    if (target.id === "issue-vm-grant-member") recipient = target.value;
    const provider = target.dataset.providerOn;
    if (provider) return switchProvider(target as unknown as HTMLInputElement, provider);
    const id = target.dataset.hostSize;
    if (!id) return;
    if (target.value === "custom") {
      root!.querySelector(`#vm-host-edit-${id}`)?.setAttribute("open", "");
      root!.querySelector<HTMLElement>(`#${hostField(id, "vmVcpus")}`)?.focus();
      return;
    }
    const size = target.value.split("/");
    for (const [index, key] of ["vmVcpus", "vmMemoryGb", "vmDiskGb"].entries())
      root!.querySelector<HTMLInputElement>(`#${hostField(id, key)}`)!.value = size[index]!;
  };
  /* Invariant: Keeps a host's size list in step with its number fields without a repaint while typing. */
  const input = (event: Event) => {
    const id = /^vm-host-(.+)-vm(?:Vcpus|MemoryGb|DiskGb)$/.exec((event.target as Element).id)?.[1];
    if (!id) return;
    const select = root!.querySelector<HTMLSelectElement>(`#vm-host-size-${id}`)!;
    const size = vmSize(
      (key) => root!.querySelector<HTMLInputElement>(`#${hostField(id, key)}`)!.value,
    );
    select.value = [...select.options].some(({ value }) => value === size) ? size : "custom";
  };
  const clearGrant = () => {
    recipient = "";
    for (const id of ["issue-vm-grant-limit", "issue-vm-grant-ends"])
      root!.querySelector<HTMLInputElement>(`#${id}`)!.value = "";
    root!.querySelector("#issue-vm-grant-add")?.removeAttribute("open");
    root!.querySelector<HTMLElement>("#issue-vm-grant-add > summary")?.focus();
  };
  const click = (event: Event) => {
    const target = event.target as HTMLElement;
    if (target.closest("[data-grant-cancel]")) {
      delete notes.grants;
      clearGrant();
      repaint();
      return;
    }
    const move = target.closest<HTMLElement>("[data-move]");
    if (move && admin() && engine && !busy) {
      const from = Number(move.dataset.index);
      const to = from + Number(move.dataset.move);
      const next = order.slice();
      const provider = next[from]!;
      next.splice(from, 1);
      next.splice(to, 0, provider);
      void run("order", `${providerName(provider)} moved to position ${to + 1}.`, async () => {
        order = await request<string[]>(engine!, ORDER_PATH, "PUT", next);
      }).then(() => {
        const index = order.indexOf(provider);
        root
          ?.querySelector<HTMLElement>(
            `[data-index="${index}"][data-move="${move.dataset.move}"], [data-index="${index}"]:only-child`,
          )
          ?.focus();
      });
      return;
    }
    const revoke = target.closest<HTMLElement>("[data-revoke]")?.dataset.revoke;
    if (!revoke || !engine || busy) return;
    void run("grants", "Grant revoked.", async () => {
      await request(engine!, `/api/settings/issue-vm/grants/${revoke}`, "DELETE");
      await refreshMembers("Grant revoked.");
    });
  };
  const listeners = { submit, reset, click, change, input };
  return {
    mount(next: HTMLElement, nextEngine: string | null) {
      if (root === next && engine === nextEngine) return;
      for (const [name, listener] of Object.entries(listeners))
        root?.removeEventListener(name, listener);
      root = next;
      engine = nextEngine;
      loaded = false;
      limits = null;
      spend = null;
      providers = null;
      order = [];
      vms = null;
      members = [];
      failingDeletes = [];
      runners = [];
      hosts = new Map();
      notes = {};
      draft = new Map();
      busy = null;
      error = null;
      saved = null;
      for (const [name, listener] of Object.entries(listeners))
        root.addEventListener(name, listener);
      paint();
      void load();
    },
  };
}

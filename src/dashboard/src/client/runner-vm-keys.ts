import { journalCaught } from "../journal";
import { readCsrfToken } from "./csrf";
import { ago, clock, esc } from "./format";
import { routeHref } from "./route";
import type { Runner } from "./runners";
import { renderMarkup } from "./theme";
import type { VmProviderEntry, VmProviderCheck, VmProviderStatus } from "./vm-provider-catalogue";

type Name = string;
type Provider = string;
type Check = VmProviderCheck;
type Entry = VmProviderEntry;
type Status = VmProviderStatus;
type Fact = Check["facts"][number];

const TAILSCALE = {
  key: "tailscale",
  label: "Tailscale auth key",
  help: "Runner VMs that need a tailnet use this key. Make it reusable and pre-authorized, tagged tag:paws-runner. In your tailnet policy, let admins own tag:paws-runner and allow it to reach the Paws host on ports 8787 and 8788.",
};
const OPTIONS = {
  runnerImage: {
    key: "exeDevImage",
    label: "Use the Paws runner image",
    hint: "Start issue VMs with the pinned runner image when it exists for this runner version.",
  },
  standalone: {
    key: "exeDevStandalone",
    label: "Use standalone issue VMs",
    hint: "Reserve capacity for each issue VM instead of sharing the team pool. Requires a plan that supports standalone VMs.",
  },
} as const;
type PluginOption = keyof typeof OPTIONS;
type IssueVmProviderSettings = Record<string, unknown> &
  Partial<Record<(typeof OPTIONS)[PluginOption]["key"], boolean>>;

const BADGE: Record<string, [string, string, string]> = {
  working: ["ok", "✓", "Working"],
  limited: ["warn", "!", "Limited"],
  rejected: ["rejected", "✕", "Key rejected"],
  unreachable: ["err", "⚠", "Can't reach"],
  off: ["", "○", "Off"],
  missing: ["", "–", "Not connected"],
  managed: ["", "–", "Not configured"],
  unavailable: ["", "–", "Not available"],
  unchecked: ["", "…", "Not checked yet"],
};
const FACT: Record<string, string> = {
  key: "Key",
  plan: "Plan",
  sizes: "Sizes",
  vms: "VMs",
  stopped_vms: "Stopped VMs",
  join: "Last join",
};
const LEVEL: Record<Fact["level"], string> = {
  ok: "",
  warn: "text-state-awaiting",
  error: "text-state-failed",
};

const badge = (state: string) => {
  const [tone, icon, word] = BADGE[state]!;
  return `<span class="st ${tone}" data-provider-state><span aria-hidden="true">${icon}</span>${word}</span>`;
};
const stateOf = (entry: Entry) =>
  !entry.set ? "missing" : entry.off ? "off" : (entry.check?.state ?? "unchecked");
const when = (at: number) => ago(new Date(at).toISOString(), new Date().toISOString());

function facts(check: Check | null) {
  if (!check?.facts.length) return "";
  const items = check.facts
    .map(
      (fact) =>
        `<div class="min-w-0"><dt class="muted">${esc(FACT[fact.name] ?? fact.name)}</dt><dd class="m-0 text-sm ${LEVEL[fact.level]}">${esc(fact.text)}</dd></div>`,
    )
    .join("");
  return `<dl class="m-0 grid min-w-0 grid-cols-[repeat(auto-fit,minmax(9rem,1fr))] gap-3" data-provider-facts>${items}</dl>`;
}

function alert(check: Check | null) {
  return check && (check.state === "rejected" || check.state === "unreachable")
    ? `<p class="settings-message err text-state-failed" role="alert">${esc(check.message)}</p>`
    : "";
}

export function createRunnerVmKeys() {
  let root: HTMLElement | undefined;
  let engine = "";
  let status: Status | null = null;
  let fleet: Runner[] = [];
  let snapshots: Record<string, string | null> | null = null;
  let issueVm: IssueVmProviderSettings | null = null;
  let connecting: Name | null = null;
  let replacing: Name | null = null;
  let found: Check | null | undefined;
  let busy: string | null = null;
  let message = "";
  let failed = false;

  const plugins = () => (status?.pluginsEnabled ? status.plugins : []);
  const plugin = (id: string) => plugins().find((item) => item.id === id);
  const credential = (id: string) => (id === "tailscale" ? TAILSCALE : plugin(id)?.credential);
  const title = (id: string) => (id === "tailscale" ? "Tailscale" : (plugin(id)?.label ?? id));
  const entryOf = (id: string) => (id === "tailscale" ? status!.tailscale : plugin(id)!.status);
  const names = () => ["tailscale", ...plugins().map(({ id }) => id)];
  const keyForm = (name: Name, submit: string) => {
    const field = credential(name);
    if (!field) return "";
    const key = esc(field.key);
    return `<form class="col" data-runner-vm-key="${key}"><div class="settings-field"><label for="runner-vm-${key}">${esc(field.label)}</label><input id="runner-vm-${key}" name="${key}" type="password" required autocomplete="off" spellcheck="false"></div><p class="muted">${esc(field.help)}</p><div class="row"><button class="btn primary" type="submit"${busy ? " disabled" : ""}>${submit}</button><button class="btn" type="button" data-cancel>Cancel</button></div></form>`;
  };

  const toggle = (name: Provider, entry: Entry) =>
    `<label class="settings-inherit"><input type="checkbox" role="switch" data-provider-on="${esc(name)}"${entry.off ? "" : " checked"}${busy ? " disabled" : ""}><span class="min-w-0 flex-1">Make new VMs here</span></label>`;

  const runners = (name: Provider) => {
    const list = entryOf(name).vms;
    if (list === undefined)
      return '<p class="muted" data-provider-runners-unavailable>Runners could not be listed.</p>';
    if (list.length === 0) return `<p class="muted">No runners on ${esc(title(name))}.</p>`;
    return `<ul class="m-0 list-none p-0" aria-label="Runners on ${esc(title(name))}" data-provider-runners>${list
      .map((vm) => {
        const runner = fleet.find((r) => r.id === vm.runnerId);
        const cpus = runner?.metrics?.cpuCount;
        const memory = runner?.metrics?.memoryTotalBytes;
        const size =
          [
            cpus ? `${cpus} ${cpus === 1 ? "CPU" : "CPUs"}` : "",
            memory ? `${Math.round(memory / 1024 ** 3)} GB` : "",
          ]
            .filter(Boolean)
            .join(" · ") || "Size not reported";
        const state = vm.step !== "ready" || !runner ? vm.step : runner.status;
        return `<li class="between"><span class="min-w-0 font-semibold">${esc(runner?.name ?? vm.vmName)}</span><span class="row"><span class="muted">${esc(size)}</span><span class="tag">${esc(state)}</span></span>${vm.failure ? `<span class="basis-full text-sm text-state-failed" data-vm-failure>${esc(vm.failure)}</span>` : ""}</li>`;
      })
      .join("")}</ul>`;
  };

  const connectSteps = (name: Name) => {
    const entry = entryOf(name);
    const saved = found !== undefined;
    const step = (n: number, heading: string, body: string) =>
      `<li class="col"><h4>${n}. ${heading}</h4>${body}</li>`;
    const result = !saved
      ? '<p class="muted">Paws checks the key when you save it.</p>'
      : found
        ? `<div class="col" data-connect-result>${badge(found.state)}<p>${esc(found.message)}</p>${facts(found)}</div>`
        : '<p class="muted" data-connect-result>Saved. Paws checks the key on its next round.</p>';
    const on = !plugin(name)?.canPlace
      ? ""
      : step(
          3,
          "Turn it on",
          `${saved ? toggle(name, entry) : '<p class="muted">Save the key first.</p>'}<p class="muted">Set limits in <a href="${routeHref({ view: "workspace", page: "issue-vms" })}">Workspace › Issue VMs</a>.</p>`,
        );
    return `<ol class="m-0 col list-none p-0" data-connect="${esc(name)}">${step(1, "Paste the key", saved ? '<p class="muted">Key saved.</p>' : keyForm(name, "Save and check"))}${step(2, "See what Paws found", result)}${on}</ol>${saved ? '<div class="row"><button class="btn" type="button" data-cancel>Done</button></div>' : ""}`;
  };

  const optionControls = (id: string) => {
    if (!issueVm) return "";
    const options = plugin(id)?.options ?? [];
    return options
      .map((option) => {
        const field = OPTIONS[option];
        const domId = `vm-option-${esc(id)}-${esc(option)}`;
        return `<div class="col"><label class="settings-inherit" for="${domId}"><input type="checkbox" role="switch" id="${domId}" aria-describedby="${domId}-hint" data-plugin-option="${esc(option)}" data-plugin-id="${esc(id)}"${issueVm?.[field.key] ? " checked" : ""}${busy ? " disabled" : ""}><span>${field.label}</span></label><p id="${domId}-hint" class="muted text-sm">${field.hint}</p></div>`;
      })
      .join("");
  };

  const row = (name: Name) => {
    const entry = entryOf(name);
    const check = entry.check;
    const definition = plugin(name);
    const field = credential(name);
    const checked = !entry.set
      ? ""
      : check
        ? `<span class="muted text-sm" data-checked>Checked ${when(check.checkedAt)}</span>`
        : name === "tailscale" || definition?.canCheck
          ? '<span class="muted text-sm" data-checked>Not checked yet.</span>'
          : "";
    const health = badge(
      !entry.set && !field
        ? "managed"
        : definition && entry.set && !definition.canPlace
          ? "unavailable"
          : stateOf(entry),
    );
    const connect =
      field && !entry.set
        ? `<button class="btn primary self-start" type="button" data-connect-open="${esc(name)}">Connect</button>`
        : "";
    const placement =
      definition?.canPlace && field && entry.set && connecting !== name
        ? `${toggle(name, entry)}<p class="muted text-sm">Turning this off stops new VMs, not cleanup of existing VMs.</p>`
        : "";
    const details =
      connecting === name
        ? connectSteps(name)
        : entry.set
          ? `<div class="col">${alert(check)}${facts(check)}<div class="row">${definition?.canCheck ? `<button class="btn" type="button" data-check="${esc(name)}"${busy ? " disabled" : ""}>${busy === `check:${name}` ? "Checking…" : "Check now"}</button>` : ""}${field ? `<button class="btn" type="button" data-replace="${esc(name)}">Replace key</button><button class="btn" type="button" data-clear="${esc(field.key)}"${busy ? " disabled" : ""}>Remove key</button>` : ""}</div>${replacing === name ? keyForm(name, "Save and check") : ""}</div>`
          : connect;
    const supporting =
      name === "tailscale"
        ? `<p class="muted">${esc(TAILSCALE.help)}</p>`
        : `${definition?.note ? `<p class="muted" data-provider-note>${esc(definition.note)}</p>` : ""}${entry.set || entry.vms?.length ? runners(name) : ""}`;
    const snapshot =
      definition?.supportsSnapshots && snapshots !== null
        ? `<form class="col" data-provider-snapshot="${esc(name)}"><div class="settings-field"><label for="vm-snapshot-${esc(name)}">Issue VM snapshot</label><input id="vm-snapshot-${esc(name)}" name="snapshot" autocomplete="off" value="${esc(snapshots[name] ?? "")}"><p class="sub">Optional. Leave blank to install the runner when the VM starts.</p></div><div><button class="btn" type="submit"${busy ? " disabled" : ""}>Save snapshot</button></div></form>`
        : "";
    return `<article class="grid min-w-0 grid-cols-1 items-start gap-4 border-t border-border py-4 first:border-t-0 first:pt-0 last:pb-0 md:grid-cols-[11rem_minmax(0,1fr)]" data-vm-provider="${esc(name)}"><div class="col"><h3 class="min-w-0">${esc(title(name))}</h3><div class="flex min-w-0 flex-col items-start gap-1">${health}${checked}</div></div><div class="col min-w-0">${supporting}${placement}${details}${optionControls(name)}${snapshot}</div></article>`;
  };

  const summary = () => {
    const s = status!;
    const shown = plugins().filter(({ status: entry }) => entry.set || !!entry.vms?.length);
    const working = shown.filter(
      ({ status: entry, canPlace }) => canPlace && ["working", "limited"].includes(stateOf(entry)),
    );
    const problems = names().flatMap((name) => {
      const entry = entryOf(name);
      const state = entry.set && !entry.off ? entry.check?.state : undefined;
      const failures = entry.vms?.filter((vm) => vm.failure).length ?? 0;
      return [
        ...(state === "rejected" ? [`${title(name)} rejected the key`] : []),
        ...(state === "unreachable" ? [`${title(name)} can't be reached`] : []),
        ...(failures
          ? [`${failures} ${failures === 1 ? "VM" : "VMs"} failed on ${title(name)}`]
          : []),
      ];
    });
    const next =
      s.nextCheckAt === null
        ? "No check is scheduled."
        : `Next check at ${clock(new Date(s.nextCheckAt).toISOString())}.`;
    const count = shown.length
      ? `${working.length} of ${shown.length} VM providers working.`
      : "No VM provider plugin connected.";
    const issues = problems.length
      ? ` <span class="text-state-failed" data-vm-problems>${esc(problems.join(", "))}.</span>`
      : "";
    return `<p class="sub" data-vm-summary>${count}${issues} ${next}</p>`;
  };

  const paint = () => {
    if (!root) return;
    const note = message
      ? `<p class="settings-message${failed ? " err" : ""}" role="${failed ? "alert" : "status"}">${esc(message)}</p>`
      : "";
    const providers = status?.pluginsEnabled
      ? plugins().length
        ? `${summary()}<div class="card">${plugins()
            .map(({ id }) => row(id))
            .join("")}</div>`
        : '<p class="muted">No VM provider plugins are available.</p>'
      : '<p class="muted">VM provider plugins are off. Turn them on in <a href="' +
        routeHref({ view: "workspace", page: "experimental" }) +
        '">Workspace › Experimental</a>.</p>';
    const body = status
      ? `${note}<section class="col" aria-labelledby="vm-providers-heading"><h2 id="vm-providers-heading">VM provider plugins</h2>${providers}</section><section class="col" aria-labelledby="vm-network-heading"><h2 id="vm-network-heading">Network</h2><div class="card">${row("tailscale")}</div></section>`
      : note || '<p class="muted">Loading VM provider plugins…</p>';
    renderMarkup(root, `<div class="col">${body}</div>`);
  };

  const call = async (path: string, method = "GET", body?: unknown) => {
    const response = await fetch(new URL(path, engine), {
      method,
      cache: "no-store",
      headers: { "Content-Type": "application/json", "x-paws-csrf": readCsrfToken(document) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error ?? `Request failed (${response.status}).`);
    return data;
  };

  const loadRunners = async () => {
    const list = (await call("/api/runners").catch(() => ({}))) as { runners?: Runner[] };
    fleet = list.runners ?? [];
  };

  const run = async (key: string, done: string, work: () => Promise<string | void>) => {
    busy = key;
    paint();
    try {
      message = (await work()) || done;
      failed = false;
    } catch (error) {
      journalCaught(error, "runner-vm-keys.request", null);
      message = error instanceof Error ? error.message : "Try again.";
      failed = true;
    }
    busy = null;
    paint();
  };

  const load = () =>
    run("load", "", async () => {
      [, status] = await Promise.all([loadRunners(), call("/api/settings/vm-providers")]);
      await Promise.all([
        plugins().some(({ supportsSnapshots }) => supportsSnapshots)
          ? call("/api/settings/issue-vm/spend").then(
              (spend: { snapshots?: Record<string, string | null> }) =>
                (snapshots = spend.snapshots ?? {}),
            )
          : null,
        plugins().some(({ options }) => !!options?.length)
          ? call("/api/settings/issue-vm").then(
              (settings: IssueVmProviderSettings) => (issueVm = settings),
            )
          : null,
      ]);
    });

  const nameOf = (key: string) => names().find((id) => credential(id)?.key === key);

  const submit = (event: Event) => {
    const form = event.target as HTMLFormElement;
    const id = form.dataset.providerSnapshot;
    if (id && plugin(id)?.supportsSnapshots && !busy) {
      event.preventDefault();
      const value = form.querySelector("input")!.value.trim() || null;
      void run(`snapshot:${id}`, "Snapshot saved.", async () => {
        const saved = (await call("/api/settings/issue-vm/spend", "PUT", {
          snapshots: { [id]: value },
        })) as { snapshots?: Record<string, string | null> };
        snapshots = saved.snapshots ?? {};
      });
      return;
    }
    const key = form.dataset.runnerVmKey;
    if (!key || busy) return;
    event.preventDefault();
    const value = form.querySelector("input")!.value;
    const name = nameOf(key);
    const field = name && credential(name);
    if (!field) return;
    void run(`save:${esc(name)}`, "", async () => {
      const saved = await call("/api/settings/runner-vm-keys", "PUT", { [key]: value });
      status = await call("/api/settings/vm-providers");
      if (connecting === name) {
        found = saved.check ?? null;
        return;
      }
      replacing = null;
      return saved.check?.message ?? `Saved the ${field.label}.`;
    });
  };

  const change = (event: Event) => {
    const input = event.target as HTMLInputElement;
    const option = input.dataset.pluginOption as PluginOption | undefined;
    const providerId = input.dataset.pluginId;
    if (option && providerId && plugin(providerId)?.options?.includes(option) && !busy) {
      const { key, label } = OPTIONS[option];
      const on = input.checked;
      void run(`option:${option}`, `${label}: ${on ? "on" : "off"}.`, async () => {
        issueVm = await call("/api/settings/issue-vm", "PATCH", { [key]: on });
      });
      return;
    }
    const provider = input.dataset.providerOn;
    if (!provider || !plugin(provider)?.canPlace || !credential(provider) || busy) return;
    const on = input.checked;
    void run(
      `switch:${provider}`,
      `${title(provider)} is ${on ? "on" : "off"} for new VMs.`,
      async () => {
        status = await call("/api/settings/vm-providers", "PUT", { provider, off: !on });
      },
    );
  };

  const click = (event: Event) => {
    const target = (event.target as HTMLElement).closest<HTMLElement>(
      "[data-check],[data-replace],[data-clear],[data-connect-open],[data-cancel]",
    );
    if (!target || busy) return;
    const { check, replace, clear, connectOpen } = target.dataset;
    if (check && plugin(check)?.canCheck)
      void run(`check:${check}`, `Checked ${title(check)}.`, async () => {
        status = await call("/api/settings/vm-providers/check", "POST", { key: check });
      });
    else if (clear) {
      const name = nameOf(clear);
      const field = name && credential(name);
      if (!field) return;
      void run(`clear:${clear}`, `Removed the ${field.label}.`, async () => {
        await call(`/api/settings/runner-vm-keys?key=${encodeURIComponent(clear)}`, "DELETE");
        status = await call("/api/settings/vm-providers");
      });
    } else {
      replacing = replace && credential(replace) ? replace : null;
      connecting = connectOpen && credential(connectOpen) ? connectOpen : null;
      found = undefined;
      message = "";
      paint();
    }
  };

  return {
    mount(next: HTMLElement, nextEngine: string | null) {
      if ((root === next && engine === nextEngine) || !nextEngine) return;
      root?.removeEventListener("submit", submit);
      root?.removeEventListener("click", click);
      root?.removeEventListener("change", change);
      root = next;
      engine = nextEngine;
      status = null;
      snapshots = null;
      issueVm = null;
      connecting = replacing = null;
      message = "";
      root.addEventListener("submit", submit);
      root.addEventListener("click", click);
      root.addEventListener("change", change);
      void load();
    },
  };
}

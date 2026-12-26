import {
  contextFacts,
  contextLink,
  contextSection,
  contextTotal,
  workspaceContext,
} from "./workspace-context";
import { journalCaught } from "../journal";
import { readCsrfToken } from "./csrf";
import { ago, clock, esc } from "./format";
import { routeHref } from "./route";
import type { Runner } from "./runners";
import { settingsFacts, settingsStatus } from "./settings-markup";
import { paintSaveBar } from "./settings-save-bar";
import { renderMarkup } from "./theme";
import { settingsChoice, settingsRow, settingsSection } from "./ui/design-markup";
import { readVmConfiguration, vmConfigurationMarkup } from "./vm-provider-configuration";
import type { VmProviderCheck, VmProviderEntry, VmProviderStatus } from "./vm-provider-catalogue";

type Fact = VmProviderCheck["facts"][number];
type Tone = Parameters<typeof settingsStatus>[0];
type RunnerPrice = { runnerId: string; name: string; monthlyUsd: number | null };
type Spend = {
  prices?: Record<string, number | null>;
  catalog?: {
    sizes: Record<string, { vcpus: number; memoryGb: number; hourlyUsd: number | null }[]>;
  };
};
type Panel = { id: string; mode: "connect" | "details" | "replace" | "configure" };

const SAVE = "runner-vms";
const FORM = `${SAVE}-settings-form`;
const PRICES_PATH = "/api/settings/runner-prices";
const TAILSCALE = {
  key: "tailscale",
  label: "Tailscale auth key",
  help: "Runner VMs that need a tailnet use this key. Make it reusable and pre-authorized, tagged tag:paws-runner. In your tailnet policy, let admins own tag:paws-runner and allow it to reach the Paws host on ports 8787 and 8788.",
};
const HEALTH: Record<string, [Tone, string]> = {
  working: ["ok", "Working"],
  limited: ["attention", "Limited"],
  rejected: ["bad", "Key rejected"],
  unreachable: ["bad", "Can't reach"],
  off: ["off", "Off"],
  missing: ["off", "Not connected"],
  managed: ["off", "Not configured"],
  unavailable: ["off", "Not available"],
  unchecked: ["off", "Not checked yet"],
};
const FACT: Record<string, string> = {
  key: "Key",
  plan: "Plan",
  sizes: "Sizes",
  vms: "VMs",
  stopped_vms: "Stopped VMs",
  join: "Last join",
};
const LEVEL: Record<Fact["level"], Tone> = { ok: "ok", warn: "attention", error: "bad" };
const VM_STEP: Record<string, string> = {
  create: "being created",
  install: "installing",
  enroll: "joining Paws",
  health: "being checked",
};
const hourlyUsd = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  maximumFractionDigits: 6,
});

const stateOf = (entry: VmProviderEntry) =>
  !entry.set ? "missing" : entry.off ? "off" : (entry.check?.state ?? "unchecked");
const priceValue = (text: string) => Number(text) || null;
const priceText = (usd: number | null) => (usd ? usd.toFixed(2) : "");
const hint = (html: string) => `<p class="ds-hint">${html}</p>`;

function button(label: string, attributes: string, disabled: boolean, quiet = false): string {
  return `<button class="btn" type="button"${quiet ? ' data-variant="ghost"' : ""} ${attributes}${disabled ? " disabled" : ""}>${label}</button>`;
}

export function createRunnerVmKeys(providersOnly = false) {
  let root: HTMLElement | undefined;
  let engine = "";
  let status: VmProviderStatus | null = null;
  let fleet: Runner[] = [];
  let prices: RunnerPrice[] | null = null;
  let pricesError = "";
  let spend: Spend = {};
  let loadError = "";
  let panel: Panel | null = null;
  let notice: { id: string; text: string; failed: boolean } | null = null;
  let busy: string | null = null;
  let saving = false;
  let saved: string | null = null;
  let saveError: string | null = null;
  const offDrafts = new Map<string, boolean>();
  const priceDrafts = new Map<string, string>();

  const plugins = () => status?.plugins ?? [];
  const plugin = (id: string) => plugins().find((item) => item.id === id);
  const credential = (id: string) => (id === "tailscale" ? TAILSCALE : plugin(id)?.credential);
  const title = (id: string) => (id === "tailscale" ? "Tailscale" : (plugin(id)?.label ?? id));
  const entryOf = (id: string) => (id === "tailscale" ? status!.tailscale : plugin(id)!.status);
  const nameOf = (key: string) =>
    ["tailscale", ...plugins().map(({ id }) => id)].find((id) => credential(id)?.key === key);
  const connected = (id: string) => Boolean(credential(id) && entryOf(id).set);
  const canSwitch = (id: string) =>
    plugin(id)?.installed !== false && Boolean(plugin(id)?.canPlace) && connected(id);

  const keyForm = (id: string) => {
    const field = credential(id)!;
    const input = `runner-vm-${esc(field.key)}`;
    return `<form class="settings-panel" data-runner-vm-key="${esc(field.key)}"><div class="settings-panel-field"><label for="${input}">${esc(field.label)}</label><input id="${input}" name="${esc(field.key)}" type="password" required autocomplete="off" spellcheck="false" aria-describedby="${input}-help"><p class="ds-hint" id="${input}-help">${esc(field.help)}</p></div><div class="settings-panel-actions"><button class="btn" type="submit"${busy ? " disabled" : ""}>Save and check</button>${button("Cancel", "data-cancel", false, true)}</div></form>`;
  };

  const health = (id: string) => {
    const entry = entryOf(id);
    const definition = plugin(id);
    if (definition?.installed === false) return settingsStatus("attention", "Plugin not installed");
    const state =
      !entry.set && !credential(id)
        ? "managed"
        : definition && entry.set && !definition.canPlace
          ? "unavailable"
          : stateOf(entry);
    const [tone, word] = HEALTH[state]!;
    const checked =
      entry.set && entry.check
        ? ` · checked ${ago(new Date(entry.check.checkedAt).toISOString(), new Date().toISOString())}`
        : "";
    return settingsStatus(tone, `${word}${checked}`);
  };

  const vmsOf = (id: string) =>
    (entryOf(id).vms ?? []).map((vm) => {
      if (plugin(id)?.installed === false)
        return {
          failed: true,
          html: `<span class="mono">${esc(vm.providerVmId ?? vm.vmName)}</span>`,
        };
      const runner = fleet.find((item) => item.id === vm.runnerId);
      const step = vm.step === "ready" && runner ? runner.status : vm.step;
      const state = step === "active" ? "ready" : (VM_STEP[step] ?? step);
      if (vm.failure)
        return {
          failed: true,
          html: settingsStatus("bad", `${runner?.name ?? vm.vmName} ${state}: ${vm.failure}`),
        };
      const name = runner
        ? `<a class="mono" href="${esc(routeHref({ view: "runners", id: runner.id }))}">${esc(runner.name)}</a>`
        : `<span class="mono">${esc(vm.vmName)}</span>`;
      return { failed: false, html: `<span>${name} ${esc(state)}</span>` };
    });

  const healthLine = (id: string) => {
    const [first, ...others] = vmsOf(id);
    const only =
      first && !first.failed && others.length === 0
        ? `<div data-design-primitive><span aria-hidden="true">·</span>${first.html}</div>`
        : "";
    return `<div class="settings-provider-line"><span data-provider-state>${health(id)}</span>${only}</div>`;
  };

  const runners = (id: string) => {
    const entry = entryOf(id);
    if (!entry.set && !entry.vms?.length) return "";
    if (entry.vms === undefined) return hint("Runners could not be listed.");
    const vms = vmsOf(id);
    if (vms.length === 0) return hint(`No runners on ${esc(title(id))}.`);
    if (vms.length === 1 && !vms[0]!.failed) return "";
    return `<div data-design-primitive><ul class="settings-provider-runners" aria-label="Runners on ${esc(title(id))}">${vms.map(({ html }) => `<li>${html}</li>`).join("")}</ul></div>`;
  };

  const size = (id: string) => {
    if (!canSwitch(id)) return "";
    const price = spend.prices?.[id];
    const row = spend.catalog?.sizes[id]?.find(({ hourlyUsd: rate }) => rate === price);
    return row?.hourlyUsd != null
      ? `<p class="settings-provider-size">Default size ${row.vcpus} vCPU / ${row.memoryGb} GB · <strong>${hourlyUsd.format(row.hourlyUsd)}/hr</strong></p>`
      : hint(
          `VM sizes and limits are in <a href="${routeHref({ view: "workspace", page: "issue-vms" })}">Workspace › Issue VMs</a>.`,
        );
  };

  const openButton = (id: string, mode: Panel["mode"], label: string, quiet: boolean) => {
    const open = panel?.id === id && (panel.mode === mode || mode === "details");
    return button(
      label,
      `id="runner-vm-${mode}-${esc(id)}" data-panel="${mode}" data-panel-for="${esc(id)}" aria-expanded="${open}"`,
      busy !== null,
      quiet,
    );
  };

  const actions = (id: string) => {
    const definition = plugin(id);
    if (definition?.installed === false) {
      const config = definition.configuration;
      const snapshot = config?.values.snapshot;
      const clearSnapshot =
        config?.canEdit && snapshot
          ? button("Remove snapshot setting", `data-clear-snapshot="${esc(id)}"`, busy !== null)
          : "";
      const clearKey = connected(id)
        ? button("Remove key", `data-clear="${esc(credential(id)!.key)}"`, busy !== null)
        : "";
      return `${snapshot ? hint("Saved snapshot " + esc(String(snapshot))) : ""}<div class="settings-provider-actions">${clearSnapshot}${clearKey}</div>`;
    }
    const off = offDrafts.get(id) ?? entryOf(id).off ?? false;
    const choice = canSwitch(id)
      ? settingsChoice({
          kind: "toggle",
          id: `runner-vm-on-${id}`,
          name: `on-${id}`,
          form: FORM,
          label: "Make new VMs here",
          "aria-describedby": off ? `runner-vm-off-${id}` : undefined,
          defaultChecked: !off,
          ...{ "data-provider-on": id },
        })
      : "";
    const configure = plugin(id)?.configuration?.canEdit
      ? openButton(id, "configure", "Configure", Boolean(credential(id)))
      : "";
    const buttons = connected(id)
      ? openButton(id, "details", "Key and facts", id !== "tailscale")
      : `${credential(id) ? openButton(id, "connect", "Connect", false) : ""}${configure}`;
    const note =
      choice && off
        ? `<p class="ds-hint" id="runner-vm-off-${esc(id)}">Paws still cleans up the VMs it already made here.</p>`
        : "";
    return choice || buttons
      ? `<div class="settings-provider-actions">${choice}${buttons}</div>${note}`
      : "";
  };

  const details = (id: string) => {
    const definition = plugin(id);
    const facts = (entryOf(id).check?.facts ?? []).map((fact): [string, string] => [
      FACT[fact.name] ?? fact.name,
      fact.level === "ok" ? esc(fact.text) : settingsStatus(LEVEL[fact.level], fact.text),
    ]);
    if (definition?.canCheck && status!.nextCheckAt !== null)
      facts.push(["Next check", clock(new Date(status!.nextCheckAt).toISOString())]);
    const check = definition?.canCheck
      ? button(
          busy === `check:${id}` ? "Checking…" : "Check now",
          `id="runner-vm-check-${esc(id)}" data-check="${esc(id)}"`,
          busy !== null,
        )
      : "";
    const remove = button("Remove key", `data-clear="${esc(credential(id)!.key)}"`, busy !== null);
    const configure = definition?.configuration?.canEdit
      ? openButton(id, "configure", "Configure", false)
      : "";
    return `${facts.length ? settingsFacts(facts) : ""}${id === "tailscale" ? hint(esc(TAILSCALE.help)) : ""}<div class="settings-panel-actions">${check}${openButton(id, "replace", "Replace key", false)}${remove}${configure}</div>`;
  };

  const panelOf = (id: string) => {
    if (panel?.id !== id || plugin(id)?.installed === false) return "";
    const { mode } = panel;
    const config = plugin(id)?.configuration;
    const form =
      mode === "connect" || mode === "replace"
        ? keyForm(id)
        : mode === "configure" && config
          ? vmConfigurationMarkup(id, config, busy !== null)
          : "";
    return `<div class="settings-panel" data-provider-panel>${connected(id) ? details(id) : ""}${form}</div>`;
  };

  const row = (id: string) => {
    const { check } = entryOf(id);
    const definition = plugin(id);
    const alert =
      check && (check.state === "rejected" || check.state === "unreachable")
        ? `<p class="ds-hint" role="alert">${esc(check.message)}</p>`
        : "";
    const readOnly =
      definition?.configuration?.canEdit === false &&
      definition.configuration.scope === "installation"
        ? hint("Installation settings are read-only here.")
        : "";
    const note = definition?.note ? hint(esc(definition.note)) : "";
    const message =
      notice?.id === id
        ? `<p class="settings-provider-notice" role="${notice.failed ? "alert" : "status"}">${esc(notice.text)}</p>`
        : "";
    const rowHint =
      definition?.installed === false
        ? "Reinstall the plugin to manage VMs. Removing settings keeps remote VMs intact."
        : !definition
          ? "The key that joins runner VMs to your tailnet. Required before a new cloud runner can enroll."
          : `Cloud runner VMs on ${title(id)}.${credential(id) ? " Default is on once a key is saved." : ""}`;
    return `<div role="group" aria-label="${esc(title(id))}" data-vm-provider="${esc(id)}">${settingsRow(
      { label: title(id), hint: rowHint },
      `${healthLine(id)}${alert}${definition ? runners(id) : ""}${note}${readOnly}${actions(id)}${size(id)}${message}${panelOf(id)}`,
    )}</div>`;
  };

  const priceRow = ({ runnerId, name, monthlyUsd }: RunnerPrice, index: number) => {
    const id = `runner-price-${runnerId}`;
    return settingsRow(
      {
        label: name,
        controlId: id,
        hint:
          index === 0
            ? "Optional monthly cost for this machine. Used in the VM cost ledger. Leave empty when the host has no monthly charge."
            : "Same as above. Empty is the default: no monthly price.",
      },
      `<div class="settings-number"><input id="${esc(id)}" name="${esc(id)}" form="${FORM}" type="number" inputmode="decimal" min="0" max="100000" step="0.01" placeholder="—" value="${esc(priceDrafts.get(runnerId) ?? priceText(monthlyUsd))}" aria-describedby="${esc(id)}-hint" data-runner-price="${esc(runnerId)}"><span class="settings-unit">USD / month</span></div>`,
    );
  };

  const paintBar = () => {
    if (!root?.isConnected) return;
    if (!providersOnly) {
      const assigned = prices?.filter(
        (price) => (priceDrafts.get(price.runnerId) ?? price.monthlyUsd ?? "") !== "",
      );
      const total = assigned?.reduce(
        (sum, price) => sum + Number(priceDrafts.get(price.runnerId) ?? price.monthlyUsd ?? 0),
        0,
      );
      workspaceContext(
        root,
        contextSection(
          "Monthly base cost",
          (assigned && total !== undefined
            ? contextTotal("$" + total.toFixed(2), "per month") +
              contextFacts([
                ["Priced runners", assigned.length],
                ["All runners", prices?.length ?? 0],
              ])
            : "") + contextLink("View costs", { view: "costs" }),
        ),
      );
    }
    paintSaveBar(
      SAVE,
      (providersOnly ? plugins().length && status : status || prices)
        ? { busy: saving ? "Saving…" : null, error: saveError, saved }
        : null,
    );
  };

  const paint = () => {
    if (!root) return;
    if (providersOnly && status && !plugins().length) {
      renderMarkup(root, "");
      return;
    }
    const empty = (text: string) => `<p class="settings-empty">${text}</p>`;
    const providers = status
      ? `${
          plugins()
            .map(({ id }) => row(id))
            .join("") || empty("No VM provider plugins are available.")
        }${providersOnly ? "" : settingsSection("Network") + row("tailscale")}`
      : loadError
        ? `<div class="settings-panel"><p class="settings-empty" role="alert">${esc(loadError)}</p><div class="settings-panel-actions">${button("Try again", "data-reload", busy !== null)}</div></div>`
        : '<p class="settings-empty" role="status">Loading VM providers…</p>';
    const priceRows = prices
      ? prices.map(priceRow).join("") || empty("No runners in this workspace.")
      : pricesError
        ? `<p class="settings-empty" role="alert">${esc(pricesError)}</p>`
        : '<p class="settings-empty" role="status">Loading runner prices…</p>';
    renderMarkup(
      root,
      `<div><form id="${FORM}" hidden></form>${settingsSection("VM providers")}${providers}${providersOnly ? "" : settingsSection("Runner prices") + priceRows}</div>`,
    );
    paintBar();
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

  const failure = (error: unknown) => {
    journalCaught(error, "runner-vm-keys.request", null);
    return error instanceof Error ? error.message : "Try again.";
  };

  const load = async () => {
    busy = "load";
    loadError = pricesError = "";
    paint();
    const optional = async (path: string) => {
      try {
        return await call(path);
      } catch (error) {
        failure(error);
        return {};
      }
    };
    await Promise.all([
      optional("/api/runners").then((list) => (fleet = list.runners ?? [])),
      optional("/api/settings/issue-vm/spend").then((next) => (spend = next)),
      call("/api/settings/vm-providers").then(
        (next) => (status = next),
        (error) => (loadError = failure(error)),
      ),
      !providersOnly &&
        call(PRICES_PATH).then(
          (next) => (prices = next.runners ?? []),
          (error) => (pricesError = failure(error)),
        ),
    ]);
    busy = null;
    paint();
  };

  const run = async (id: string, key: string, work: () => Promise<string>) => {
    busy = key;
    notice = null;
    paint();
    try {
      notice = { id, text: await work(), failed: false };
    } catch (error) {
      notice = { id, text: failure(error), failed: true };
    }
    busy = null;
    paint();
  };

  const saveDrafts = async () => {
    saving = true;
    saved = saveError = null;
    paintBar();
    const count = offDrafts.size + priceDrafts.size;
    let subject = "";
    try {
      for (const [id, off] of [...offDrafts]) {
        subject = title(id);
        status = await call("/api/settings/vm-providers", "PUT", { provider: id, off });
        if (offDrafts.get(id) === off) offDrafts.delete(id);
      }
      for (const [runnerId, text] of [...priceDrafts]) {
        const runner = prices?.find((item) => item.runnerId === runnerId);
        if (!runner) continue;
        subject = runner.name;
        const next = await call(PRICES_PATH, "PUT", { runnerId, monthlyUsd: priceValue(text) });
        runner.monthlyUsd = next.monthlyUsd;
        if (priceDrafts.get(runnerId) === text) priceDrafts.delete(runnerId);
      }
      saved = count ? "Runner VM settings saved." : "Nothing to save.";
    } catch (error) {
      saveError = `${subject} was not saved: ${failure(error)}`;
    }
    saving = false;
    resetPrices();
    paint();
  };

  const resetPrices = () => {
    for (const input of root?.querySelectorAll<HTMLInputElement>("[data-runner-price]") ?? [])
      if (!priceDrafts.has(input.dataset.runnerPrice!)) input.value = input.defaultValue;
  };

  const reset = (event: Event) => {
    if ((event.target as HTMLElement).id !== FORM || saving) return;
    offDrafts.clear();
    priceDrafts.clear();
    saved = saveError = null;
    resetPrices();
    paint();
  };

  const submit = (event: Event) => {
    const form = event.target as HTMLFormElement;
    event.preventDefault();
    if (form.id === FORM) {
      if (!saving && !busy) void saveDrafts();
      return;
    }
    if (busy || saving) return;
    const id = form.dataset.vmConfig;
    if (id) {
      const config = plugin(id)?.configuration;
      if (!config?.canEdit || panel?.id !== id) return;
      const configuration = readVmConfiguration(form, config);
      if (Object.keys(configuration).length === 0) {
        notice = { id, text: "Enter a value before saving.", failed: true };
        paint();
        return;
      }
      void run(id, `configuration:${id}`, async () => {
        status = await call("/api/settings/vm-providers", "PUT", { provider: id, configuration });
        panel = connected(id) ? { id, mode: "details" } : null;
        return config.restartRequired
          ? "Settings saved. Restart Paws to apply them."
          : "Settings saved.";
      });
      return;
    }
    const key = form.dataset.runnerVmKey;
    const name = key && nameOf(key);
    if (!name) return;
    const input = form.querySelector("input")!;
    const value = input.value;
    input.value = "";
    void run(name, `save:${name}`, async () => {
      const answer = await call("/api/settings/runner-vm-keys", "PUT", { [key]: value });
      status = await call("/api/settings/vm-providers");
      panel = { id: name, mode: "details" };
      return answer.check?.message ?? "Key saved. Paws checks it on its next round.";
    });
  };

  const change = (event: Event) => {
    const input = event.target as HTMLInputElement;
    const { providerOn, runnerPrice } = input.dataset;
    if (providerOn && canSwitch(providerOn)) {
      const off = !input.checked;
      if (off === (entryOf(providerOn).off ?? false)) offDrafts.delete(providerOn);
      else offDrafts.set(providerOn, off);
      saved = saveError = null;
      paint();
    } else if (runnerPrice) {
      const runner = prices?.find((item) => item.runnerId === runnerPrice);
      if (!runner) return;
      if (!input.validity?.badInput && priceValue(input.value) === (runner.monthlyUsd || null))
        priceDrafts.delete(runnerPrice);
      else priceDrafts.set(runnerPrice, input.value);
      saved = saveError = null;
      paintBar();
    }
  };

  const focus = (id: string) => root?.querySelector<HTMLElement>(`[id="${id}"]`)?.focus();

  const show = (next: Panel | null) => {
    panel = next;
    notice = null;
    paint();
  };

  const click = (event: Event) => {
    const target = (event.target as HTMLElement).closest<HTMLElement>(
      "[data-check],[data-clear],[data-clear-snapshot],[data-panel],[data-cancel],[data-reload]",
    );
    if (!target || busy || saving) return;
    const { check, clear, clearSnapshot, panelFor: id, cancel, reload } = target.dataset;
    if (reload !== undefined) void load();
    else if (check && plugin(check)?.canCheck)
      void run(check, `check:${check}`, async () => {
        status = await call("/api/settings/vm-providers/check", "POST", { key: check });
        return `Checked ${title(check)}.`;
      });
    else if (
      clearSnapshot &&
      plugin(clearSnapshot)?.installed === false &&
      plugin(clearSnapshot)?.configuration?.canEdit
    ) {
      void run(clearSnapshot, "snapshot:" + clearSnapshot, async () => {
        status = await call("/api/settings/vm-providers", "PUT", {
          provider: clearSnapshot,
          configuration: { snapshot: null },
        });
        return "Removed the saved snapshot setting.";
      });
    } else if (clear) {
      const name = nameOf(clear);
      if (!name) return;
      const label = credential(name)!.label;
      void run(name, `clear:${clear}`, async () => {
        await call(`/api/settings/runner-vm-keys?key=${encodeURIComponent(clear)}`, "DELETE");
        status = await call("/api/settings/vm-providers");
        panel = null;
        offDrafts.delete(name);
        return `Removed the ${label}.`;
      });
    } else if (cancel !== undefined && panel) {
      const { id: name, mode } = panel;
      show(connected(name) ? { id: name, mode: "details" } : null);
      focus(`runner-vm-${mode}-${name}`);
    } else if (id) {
      const mode = target.dataset.panel as Panel["mode"];
      const close = target.getAttribute("aria-expanded") === "true";
      show(
        !close
          ? { id, mode }
          : mode !== "details" && connected(id)
            ? { id, mode: "details" }
            : null,
      );
      if (!close && mode !== "details")
        root?.querySelector<HTMLElement>("[data-provider-panel] form :is(input, select)")?.focus();
    }
  };

  return {
    mount(next: HTMLElement, nextEngine: string | null) {
      if ((root === next && engine === nextEngine) || !nextEngine) return;
      const events = { submit, reset, click, change, input: change };
      for (const [name, listener] of Object.entries(events)) {
        root?.removeEventListener(name, listener);
        next.addEventListener(name, listener);
      }
      root = next;
      engine = nextEngine;
      status = prices = panel = notice = null;
      saved = saveError = null;
      spend = {};
      offDrafts.clear();
      priceDrafts.clear();
      void load();
    },
  };
}

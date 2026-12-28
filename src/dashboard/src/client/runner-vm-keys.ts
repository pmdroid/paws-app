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
import { settingsFacts, settingsStatus } from "./settings-markup";
import { paintSaveBar } from "./settings-save-bar";
import { renderMarkup } from "./theme";
import { settingsChoice, settingsRow, settingsSection } from "./ui/design-markup";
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
type Panel = { id: string; mode: "connect" | "details" | "replace" };

const SAVE = "runner-vms";
const FORM = `${SAVE}-settings-form`;
const PRICES_PATH = "/api/settings/runner-prices";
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
  sign_in: "Sign-in",
  scopes: "Scopes",
  devices: "Devices",
  tag: "Tag owner",
  rules: "Access to Paws",
  preview: "Preview access",
  magic_dns: "MagicDNS",
  https: "HTTPS",
};
const LEVEL: Record<Fact["level"], Tone> = { ok: "ok", warn: "attention", error: "bad" };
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

/* Why: The Runner VMs page shows every provider's state. A provider's own plugin page mounts the same rows for that provider alone, with its key and switch. */
export function createRunnerVmKeys() {
  let only: string | null = null;
  let root: HTMLElement | undefined;
  let engine = "";
  let status: VmProviderStatus | null = null;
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
  let switching: { id: string; off: boolean } | null = null;
  const priceDrafts = new Map<string, string>();

  const plugins = () => status?.plugins ?? [];
  const plugin = (id: string) => plugins().find((item) => item.id === id);
  const credential = (id: string) => plugin(id)?.credential;
  const title = (id: string) => plugin(id)?.label ?? id;
  const entryOf = (id: string) => plugin(id)!.status;
  const nameOf = (key: string) => plugins().find((item) => item.credential?.key === key)?.id;
  const connected = (id: string) => Boolean(credential(id) && entryOf(id).set);
  const canCheck = (id: string) => Boolean(plugin(id)?.canCheck);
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

  const healthLine = (id: string) =>
    `<div class="settings-provider-line"><span data-provider-state>${health(id)}</span></div>`;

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
      const clearKey = connected(id)
        ? button("Remove key", `data-clear="${esc(credential(id)!.key)}"`, busy !== null)
        : "";
      return `<div class="settings-provider-actions">${clearKey}</div>`;
    }
    const off = switching?.id === id ? switching.off : (entryOf(id).off ?? false);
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
    const buttons = connected(id)
      ? openButton(id, "details", "Key and facts", true)
      : credential(id)
        ? openButton(id, "connect", "Connect", false)
        : "";
    const note =
      choice && off
        ? `<p class="ds-hint" id="runner-vm-off-${esc(id)}">Paws still cleans up the VMs it already made here.</p>`
        : "";
    return choice || buttons
      ? `<div class="settings-provider-actions">${choice}${buttons}</div>${note}`
      : "";
  };

  const details = (id: string) => {
    const facts = (entryOf(id).check?.facts ?? []).map((fact): [string, string] => [
      FACT[fact.name] ?? fact.name,
      fact.level === "ok" ? esc(fact.text) : settingsStatus(LEVEL[fact.level], fact.text),
    ]);
    const checkable = canCheck(id);
    if (checkable && status!.nextCheckAt !== null)
      facts.push(["Next check", clock(new Date(status!.nextCheckAt).toISOString())]);
    const check = checkable
      ? button(
          busy === `check:${id}` ? "Checking…" : "Check now",
          `id="runner-vm-check-${esc(id)}" data-check="${esc(id)}"`,
          busy !== null,
        )
      : "";
    const remove = button("Remove key", `data-clear="${esc(credential(id)!.key)}"`, busy !== null);
    return `${facts.length ? settingsFacts(facts) : ""}<div class="settings-panel-actions">${check}${openButton(id, "replace", "Replace key", false)}${remove}</div>`;
  };

  const panelOf = (id: string) => {
    if (panel?.id !== id || plugin(id)?.installed === false) return "";
    const form = panel.mode === "details" ? "" : keyForm(id);
    return `<div class="settings-panel" data-provider-panel>${connected(id) ? details(id) : ""}${form}</div>`;
  };

  const row = (id: string) => {
    const { check } = entryOf(id);
    const definition = plugin(id);
    // Why: Only the plugin's own page changes a provider. One without its plugin has no page, so its key is removed here.
    const summary = only === null && definition !== undefined && definition.installed !== false;
    const alert =
      check && (check.state === "rejected" || check.state === "unreachable")
        ? `<p class="ds-hint" role="alert">${esc(check.message)}</p>`
        : "";
    const note = definition?.note ? hint(esc(definition.note)) : "";
    const message =
      notice?.id === id
        ? `<p class="settings-provider-notice" role="${notice.failed ? "alert" : "status"}">${esc(notice.text)}</p>`
        : "";
    const rowHint =
      definition?.installed === false
        ? `Reinstall the plugin to manage VMs.${connected(id) ? " Removing the key keeps remote VMs intact." : ""}`
        : `Cloud runner VMs on ${title(id)}.${credential(id) && !summary ? " Default is on once a key is saved." : ""}`;
    const controls = summary
      ? `<div class="settings-provider-actions"><a class="btn compact" href="${routeHref({ view: "workspace", page: "plugins", plugin: `vm-provider:${id}` })}" aria-label="Settings of ${esc(title(id))}">Settings</a></div>`
      : `${note}${actions(id)}${size(id)}${message}${panelOf(id)}`;
    return `<div role="group" aria-label="${esc(title(id))}" data-vm-provider="${esc(id)}">${settingsRow(
      { label: title(id), hint: rowHint },
      `${healthLine(id)}${alert}${controls}`,
    )}</div>`;
  };

  const networkRow = () => {
    const net = status?.network;
    if (!net)
      return settingsRow(
        { label: "Direct", hint: "Runner VMs connect to Paws at the addresses you provide." },
        "",
      );
    const { direct, network } = net.settings;
    const label = (id: string) => id.charAt(0).toUpperCase() + id.slice(1);
    const facts: [string, string][] = [];
    if (!net.check.ok) facts.push(["Addresses", esc(net.check.detail)]);
    if (net.reach)
      facts.push([
        "Last VM check",
        esc(
          net.reach.vm +
            " " +
            (net.reach.ok ? "reached Paws" : "could not reach Paws") +
            " · " +
            clock(new Date(net.reach.at).toISOString()),
        ),
      ]);
    if (net.preview)
      facts.push([
        "Last preview",
        esc(net.preview.url + " · " + clock(new Date(net.preview.at).toISOString())),
      ]);
    if (net.setup)
      facts.push(
        ["Setup", esc(net.setup.message)],
        ...net.setup.facts.map(({ name, text }): [string, string] => [
          FACT[name] ?? name,
          esc(text),
        ]),
      );
    const settings =
      net.active === "direct"
        ? ""
        : `<a class="btn compact" href="${routeHref({ view: "workspace", page: "plugins", plugin: "network:" + net.active })}">Plugin settings</a>`;
    const check = net.canCheck ? button("Check now", "data-network-check", busy !== null) : "";
    const feedback = notice?.id === "network" ? hint(esc(notice.text)) : "";
    return settingsRow(
      {
        label: label(net.active),
        hint: "Applies to all runner VMs. Restart Paws after changing the network.",
      },
      `${facts.length ? settingsFacts(facts) : ""}<form class="settings-panel" data-network>
 <div class="settings-panel-field"><label for="network-choice">Network</label><select id="network-choice" name="network">${net.choices.map((id) => `<option value="${esc(id)}" ${network === id ? "selected" : ""}>${esc(label(id))}</option>`).join("")}</select></div>
 <div class="settings-panel-field"><label for="network-private">Private networks</label><input id="network-private" name="private" value="${esc(direct.private.join(", "))}" placeholder="10.8.0.0/24, *.wg.internal">${hint("Separate CIDRs and host suffixes with commas. Local sign-in gives devices on these networks owner access over HTTPS.")}</div>
 <div class="settings-panel-field"><label for="network-preview">Preview host</label><input id="network-preview" name="preview_host" value="${esc(direct.preview_host ?? "")}" placeholder="Runner address"></div>
 <div class="settings-panel-actions"><button class="btn compact" type="submit"${busy ? " disabled" : ""}>Save network</button>${settings}${check}</div>${feedback}</form>`,
    );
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
    if (only === null) {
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
    // Why: A plugin's page has its own Save, so its switch applies at once. A save bar there would call the plugin's unsaved settings saved.
    paintSaveBar(
      SAVE,
      only === null && prices ? { busy: saving ? "Saving…" : null, error: saveError, saved } : null,
    );
  };

  const paint = () => {
    if (!root) return;
    const empty = (text: string) => `<p class="settings-empty">${text}</p>`;
    const rows = status
      ? plugins()
          .filter(({ id }) => only === null || id === only)
          .map(({ id }) => row(id))
          .join("")
      : "";
    // Why: A provider that Paws can't use yet has nothing to connect, so its page shows only its settings.
    if (only !== null && status && !rows) {
      renderMarkup(root, "");
      return;
    }
    const providers = status
      ? only === null
        ? `${rows || empty("No VM provider plugins are available.")}${settingsSection("Network")}${networkRow()}`
        : rows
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
      `<div><form id="${FORM}" hidden></form>${settingsSection(only === null ? "VM providers" : "Connection")}${providers}${only === null ? settingsSection("Runner prices") + priceRows : ""}</div>`,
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
      optional("/api/settings/issue-vm/spend").then((next) => (spend = next)),
      call("/api/settings/vm-providers").then(
        (next) => (status = next),
        (error) => (loadError = failure(error)),
      ),
      only === null &&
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
    const count = priceDrafts.size;
    let subject = "";
    try {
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
    if (form.hasAttribute("data-network")) {
      const field = (name: string) =>
        form.querySelector<HTMLInputElement>('[name="' + name + '"]')!.value.trim();
      const body = {
        network: field("network"),
        direct: {
          private: field("private")
            .split(",")
            .map((value) => value.trim())
            .filter(Boolean),
          preview_host: field("preview_host") || null,
        },
      };
      void run("network", "network", async () => {
        status = await call("/api/settings/vm-providers", "PUT", body);
        return "Network saved. Restart Paws to apply it.";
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
      const key = `switch:${providerOn}:${off}`;
      // Why: A browser reports one click twice, as input and as change.
      if (busy === key) return;
      if (busy) {
        input.checked = off;
        return;
      }
      if (off === (entryOf(providerOn).off ?? false)) return;
      switching = { id: providerOn, off };
      void run(providerOn, key, async () => {
        try {
          status = await call("/api/settings/vm-providers", "PUT", { provider: providerOn, off });
        } catch (error) {
          input.checked = off;
          throw error;
        } finally {
          switching = null;
        }
        return off
          ? `${title(providerOn)} is off for new VMs.`
          : `${title(providerOn)} is on for new VMs.`;
      });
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
      "[data-network-check],[data-check],[data-clear],[data-panel],[data-cancel],[data-reload]",
    );
    if (!target || busy || saving) return;
    const { check, clear, panelFor: id, cancel, reload } = target.dataset;
    if (target.hasAttribute("data-network-check"))
      void run("network", "network", async () => {
        status = await call("/api/settings/vm-providers/check", "POST", {
          key: "network:" + status!.network!.active,
        });
        return status?.network?.setup?.message ?? "The next VM join will check the credential.";
      });
    else if (reload !== undefined) void load();
    else if (check && canCheck(check))
      void run(check, `check:${check}`, async () => {
        status = await call("/api/settings/vm-providers/check", "POST", { key: check });
        return `Checked ${title(check)}.`;
      });
    else if (clear) {
      const name = nameOf(clear);
      if (!name) return;
      const label = credential(name)!.label;
      void run(name, `clear:${clear}`, async () => {
        await call(`/api/settings/runner-vm-keys?key=${encodeURIComponent(clear)}`, "DELETE");
        status = await call("/api/settings/vm-providers");
        panel = null;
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
    mount(next: HTMLElement, nextEngine: string | null, provider: string | null = null) {
      if ((root === next && engine === nextEngine && only === provider) || !nextEngine) return;
      const events = { submit, reset, click, change, input: change };
      for (const [name, listener] of Object.entries(events)) {
        root?.removeEventListener(name, listener);
        next.addEventListener(name, listener);
      }
      root = next;
      engine = nextEngine;
      only = provider;
      status = prices = panel = notice = null;
      saved = saveError = null;
      spend = {};
      priceDrafts.clear();
      void load();
    },
    reload() {
      if (root?.isConnected && !busy && !saving) void load();
    },
  };
}

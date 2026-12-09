import { journalCaught } from "../journal";
import { readCsrfToken } from "./csrf";
import { esc } from "./format";
import { readHealthAlerts, renderHealthAlerts, type HealthAlert } from "./health-alerts";
import { routeHref } from "./route";
import { renderMarkup } from "./theme";

type Slack = {
  enabled: boolean;
  channelId: string | null;
  channelName: string | null;
  minSeverity: "info" | "warning" | "critical";
  sendCleared: boolean;
};
type Settings = { slack: Slack; muted: string[] };
type Kind = { id: string; label: string };
type Channel = { id: string; name: string; isMember: boolean };
type Test = { text: string; failed: boolean };

const SEVERITIES = { info: "Info", warning: "Warning", critical: "Critical" };

const toggle = (name: string, on: boolean, label: string) =>
  `<label class="ds-choice flex-nowrap!"><input type="checkbox" role="switch" name="${name}"${on ? " checked" : ""}><span class="ds-choice-mark ds-choice-toggle" aria-hidden="true"></span><span class="min-w-0">${esc(label)}</span></label>`;

async function request<T>(engine: string, path: string, method = "GET", body?: unknown) {
  const response = await fetch(new URL(`/api/settings/alerts${path}`, engine), {
    method,
    cache: "no-store",
    headers: {
      Accept: "application/json",
      ...(method === "GET"
        ? {}
        : { "Content-Type": "application/json", "x-paws-csrf": readCsrfToken(document) }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }).catch((error: unknown) => journalCaught(error, "alert-settings.request", null));
  const data = ((await response?.json().catch(() => null)) ?? {}) as T & { error?: string };
  return { ok: response?.ok === true, data };
}

export function createAlertSettings() {
  let root: HTMLElement | null = null;
  let engine: string | null = null;
  let generation = 0;
  let saved: Settings | null = null;
  let draft: Settings | null = null;
  let kinds: Kind[] = [];
  let channels: Channel[] = [];
  let slackConnected = true;
  let busy = false;
  let message: Test | null = null;
  let test: Test | null = null;
  let active: HealthAlert[] | null | undefined;
  const key = (settings: Settings | null) =>
    settings && JSON.stringify({ ...settings, muted: settings.muted.toSorted() });
  const dirty = () => key(saved) !== key(draft);
  const note = (status: Test | null, hook: string) =>
    status
      ? `<p class="settings-message${status.failed ? " err" : ""}" role="${status.failed ? "alert" : "status"}" ${hook}>${esc(status.text)}</p>`
      : "";

  const slackSection = (slack: Slack) => {
    if (!slackConnected)
      return `<div class="row"><a class="btn" href="${routeHref({ view: "workspace", page: "integrations" })}">Connect Slack</a></div>`;
    const options = channels
      .map(
        (channel) =>
          `<option value="${esc(channel.id)}"${channel.id === slack.channelId ? " selected" : ""}>#${esc(channel.name)}${channel.isMember ? "" : " · Paws isn't in this channel"}</option>`,
      )
      .join("");
    const savedChannel = saved?.slack.channelId;
    return `${toggle("enabled", slack.enabled, "Post alerts to Slack")}
      <div class="col"><div class="settings-field"><label for="alerts-channel">Channel</label><select id="alerts-channel" name="channelId"><option value="">Choose a channel</option>${options}</select></div>
      <div class="settings-field"><label for="alerts-severity">Minimum severity</label><select id="alerts-severity" name="minSeverity">${Object.entries(
        SEVERITIES,
      )
        .map(
          ([value, label]) =>
            `<option value="${value}"${slack.minSeverity === value ? " selected" : ""}>${label}</option>`,
        )
        .join("")}</select></div></div>
      ${toggle("sendCleared", slack.sendCleared, "Also post when an alert clears")}
      <div class="row"><button class="btn" type="button" data-alerts-test${savedChannel && !dirty() ? "" : " disabled"}>Send test alert</button>${dirty() ? '<span class="sub">Save first to test these settings.</span>' : ""}</div>${note(test, "data-alerts-test-result")}`;
  };

  const paint = () => {
    if (!root) return;
    const activeList =
      active === undefined
        ? note({ text: "Loading active alerts…", failed: false }, "")
        : active === null
          ? note({ text: "Alerts couldn't be loaded.", failed: true }, "")
          : renderHealthAlerts(active, new Date().toISOString()) ||
            '<p class="sub">No active alerts.</p>';
    const activeSection = `<section class="settings-section"><div class="settings-label"><h2>Active</h2></div><div class="col">${activeList}</div></section>`;
    if (!draft) {
      renderMarkup(
        root,
        `${engine ? activeSection : ""}<section class="settings-section"><div class="col">${note(message ?? { text: "Loading alert settings…", failed: false }, "")}</div></section>`,
      );
      return;
    }
    const { slack, muted } = draft;
    renderMarkup(
      root,
      `${activeSection}<form id="alert-settings-form" class="col" novalidate><fieldset class="col"${busy ? " disabled" : ""}>
      ${note(message, "")}
      <div class="row"><button class="btn primary" type="submit"${dirty() && !busy ? "" : " disabled"}>Save</button></div>
      <section class="settings-section"><div class="settings-label"><h2>Slack</h2></div><div class="col">${slackSection(slack)}</div></section>
      <section class="settings-section"><div class="settings-label"><h2>Muted</h2><p class="sub">Paws doesn't post muted alerts to Slack or export them to OpenTelemetry.</p></div><div class="col">${kinds.map((kind) => toggle(`mute:${kind.id}`, muted.includes(kind.id), kind.label)).join("")}</div></section>
      </fieldset></form>`,
    );
  };

  const load = async () => {
    if (!engine) return;
    const started = ++generation;
    message = null;
    paint();
    const [settings, slack, alerts] = await Promise.all([
      request<Settings & { kinds: Kind[] }>(engine, ""),
      request<{ channels?: Channel[] }>(engine, "/slack-channels"),
      readHealthAlerts(),
    ]);
    if (started !== generation) return;
    active = alerts;
    if (!settings.ok) {
      message = { text: settings.data.error ?? "Could not load alert settings.", failed: true };
      return paint();
    }
    ({ kinds } = settings.data);
    saved = { slack: settings.data.slack, muted: settings.data.muted };
    draft = structuredClone(saved);
    slackConnected = slack.data.error !== "slack_not_connected";
    channels = slack.data.channels ?? [];
    if (!slack.ok && slackConnected)
      message = { text: "Slack channels could not be listed.", failed: true };
    paint();
  };

  const save = async () => {
    if (!engine || !draft || busy || !dirty()) return;
    const started = generation;
    busy = true;
    message = { text: "Saving…", failed: false };
    test = null;
    paint();
    const result = await request<Settings>(engine, "", "PUT", draft);
    if (started !== generation) return;
    if (result.ok) {
      saved = { slack: result.data.slack, muted: result.data.muted };
      draft = structuredClone(saved);
    }
    message = result.ok
      ? { text: "Alert settings saved.", failed: false }
      : { text: result.data.error ?? "Could not save alert settings.", failed: true };
    busy = false;
    paint();
  };

  const sendTest = async () => {
    if (!engine || busy || dirty() || !saved?.slack.channelId) return;
    const started = generation;
    busy = true;
    test = { text: "Sending a test alert…", failed: false };
    paint();
    const result = await request<{ ok?: boolean }>(engine, "/test", "POST", {});
    if (started !== generation) return;
    const name = saved?.slack.channelName ?? saved?.slack.channelId ?? "the channel";
    test = result.data.ok
      ? { text: `Test alert sent to #${name}.`, failed: false }
      : {
          text:
            result.data.error === "not_in_channel"
              ? `Paws isn't in this channel. Invite @Paws to #${name}, then send the test again.`
              : "Could not send the test alert.",
          failed: true,
        };
    busy = false;
    paint();
  };

  const change = (event: Event) => {
    const input = event.target as HTMLInputElement;
    if (!draft) return;
    if (input.name.startsWith("mute:")) {
      const id = input.name.slice(5);
      draft.muted = input.checked
        ? [...draft.muted, id]
        : draft.muted.filter((kind) => kind !== id);
    } else if (input.name === "enabled" || input.name === "sendCleared")
      draft.slack[input.name] = input.checked;
    else if (input.name === "minSeverity")
      draft.slack.minSeverity = input.value as Slack["minSeverity"];
    else if (input.name === "channelId") {
      draft.slack.channelId = input.value || null;
      draft.slack.channelName =
        channels.find((channel) => channel.id === input.value)?.name ?? null;
    }
    [message, test] = [null, null];
    paint();
  };
  const click = (event: Event) => {
    if ((event.target as Element).closest("[data-alerts-test]")) void sendTest();
  };
  const submit = (event: Event) => {
    event.preventDefault();
    void save();
  };

  return {
    mount(next: HTMLElement, nextEngine: string | null) {
      if (root === next && engine === nextEngine) return;
      const listeners = { change, click, submit };
      for (const [type, listener] of Object.entries(listeners)) {
        root?.removeEventListener(type, listener);
        next.addEventListener(type, listener);
      }
      root = next;
      engine = nextEngine;
      [saved, draft, channels, message, test, busy] = [null, null, [], null, null, false];
      active = undefined;
      if (engine) void load();
      else {
        generation += 1;
        message = { text: "Connect to your Paws dashboard to manage alerts.", failed: true };
        paint();
      }
    },
  };
}

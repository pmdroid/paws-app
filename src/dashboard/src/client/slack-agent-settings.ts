import { journalCaught } from "../journal";
import { readCsrfToken } from "./csrf";
import { esc } from "./format";
import { routeHref } from "./route";
import { onSettingsRoleChange, settingsAreEditable } from "./settings-pages";
import { renderMarkup } from "./theme";
import { saveBar, settingsChoice, settingsRow, settingsSection } from "./ui/design-markup";
import { workspaceReader } from "./workspace";

type Provider = { id: string; label: string; endpoint: string; privacy: string };
type Limits = Record<string, number>;
export type SlackModelView = {
  revision: number;
  agent: "runner" | "api";
  provider: string | null;
  model: string | null;
  endpoint: string | null;
  limits: Limits;
  privacy: { acknowledged: boolean; zeroDataRetention: boolean; terms: string | null };
  key: { saved: boolean; revision: number | null; savedAt: number | null };
  check: {
    state: "never" | "passed" | "failed" | "outdated";
    at: number | null;
    failure: string | null;
    message: string | null;
  };
  canActivate: boolean;
  providers: Provider[];
};
type Checked = { ok: boolean; view: SlackModelView };
export type SlackChannelView = {
  installed: { teamId: string } | null;
  channel: { teamId: string; channelId: string; revision: number; current: boolean } | null;
};
/** `bot` is known only after Slack confirmed or refused the bot's membership. */
type ChannelCard = SlackChannelView & { bot?: boolean; error?: string };
export type SlackAgentState = {
  data: SlackModelView | null;
  error: string | null;
  notice: string | null;
  dirty: boolean;
  choice?: string;
  channel?: ChannelCard;
};

const MODEL_PATH = "/api/settings/slack-model";
const CHANNEL_PATH = "/api/workspaces/slack/channel";
const CONTROLS = ":is(#slack-agent-settings, #page-chrome) :is(button, input, select)";

const when = (at: number | null) => (at === null ? "" : new Date(at).toLocaleString());
const disabled = (on: boolean) => (on ? " disabled data-off" : "");

function backendRow(data: SlackModelView): string {
  const label = data.providers.find((p) => p.id === data.provider)?.label ?? data.provider;
  const text =
    data.agent === "api" ? `API agent (${esc(label ?? "")} ${esc(data.model ?? "")})` : "Runner";
  return settingsRow(
    { label: "Selected backend", hint: "Saved for this workspace. Coding work stays on runners." },
    `<p id="slack-agent-backend" role="status">Selected backend: ${text}.</p>`,
  );
}

function checkText(data: SlackModelView, dirty: boolean): [string, string] {
  if (dirty)
    return ["outdated", "Unsaved changes. Save the draft, then test the connection again."];
  const { state, at, message } = data.check;
  if (state === "passed") return ["passed", `Passed ${when(at)}.`];
  if (state === "failed") return ["failed", `Check on ${when(at)} failed. ${message ?? ""}`];
  if (state === "outdated")
    return ["outdated", `The last check (${when(at)}) was for other settings. Test again.`];
  return ["never", "Not tested yet."];
}

function modelSection(data: SlackModelView, choice = data.provider ?? ""): string {
  const same = choice === (data.provider ?? "");
  const options = [
    `<option value=""${choice === "" ? " selected" : ""}>Choose a provider</option>`,
    ...data.providers.map(
      (p) =>
        `<option value="${esc(p.id)}"${p.id === choice ? " selected" : ""}>${esc(p.label)}</option>`,
    ),
  ].join("");
  const terms =
    data.providers.find((p) => p.id === choice)?.privacy ??
    "Choose a provider to see what it keeps.";
  const l = data.limits;
  const n = (value = 0) => value.toLocaleString();
  return (
    settingsSection("Model") +
    settingsRow(
      {
        label: "Provider",
        controlId: "slack-agent-provider",
        hint: "Changing the provider removes the saved key and clears the model. Coding agents, Slack installs and MCP servers are not affected.",
      },
      `<select id="slack-agent-provider" name="provider">${options}</select>`,
    ) +
    settingsRow(
      { label: "Model", controlId: "slack-agent-model", hint: "A tool-capable model ID." },
      `<input id="slack-agent-model" name="model" type="text" autocomplete="off" spellcheck="false" value="${same ? esc(data.model ?? "") : ""}">`,
    ) +
    settingsRow(
      { label: "Data sent and billing", hint: terms },
      settingsChoice({
        kind: "checkbox",
        name: "privacyAcknowledged",
        label: "Send Slack chat to this provider",
        hint: "When Slack chat uses this backend, questions, thread history and approved shared reads go to the provider, billed to the key's account.",
        defaultChecked: same && data.privacy.acknowledged,
      }) +
        (choice === "openrouter"
          ? settingsChoice({
              kind: "checkbox",
              name: "zeroDataRetention",
              label: "Require zero data retention",
              defaultChecked: same && data.privacy.zeroDataRetention,
            })
          : ""),
    ) +
    settingsRow(
      { label: "Budgets and limits", hint: "Paws stops a reply that reaches any of these." },
      `<p id="slack-agent-limits">${n(l.requestsPerHour)} replies an hour and ${n(l.tokensPerDay)} tokens a day. Each reply: ${n((l.timeoutMs ?? 0) / 1000)} s, ${n(l.maxSteps)} tool steps, ${n(l.maxInputTokens)} input and ${n(l.maxOutputTokens)} output tokens.</p>`,
    )
  );
}

function keySection(data: SlackModelView, dirty: boolean, same: boolean): string {
  const saved = same && data.key.saved;
  const state = !same
    ? "No key for this provider. Save the draft, then save its key."
    : saved
      ? `Saved ${esc(when(data.key.savedAt))} (revision ${data.key.revision}). Paws never shows it again.`
      : "No key saved.";
  const off = dirty || data.provider === null;
  return `<form id="slack-agent-key-form" novalidate>${settingsRow(
    {
      label: "API key",
      controlId: "slack-agent-key",
      hint: "Write-only. Stored sealed for this workspace and bound to the saved provider. Save the draft before changing the key.",
    },
    `<p id="slack-agent-key-state" role="status">${state}</p><input id="slack-agent-key" name="key" type="password" autocomplete="off" spellcheck="false" aria-describedby="slack-agent-key-state"${disabled(off)}><div class="row"><button class="btn" type="submit"${disabled(off)}>${saved ? "Replace key" : "Save key"}</button>${saved ? `<button class="btn" data-variant="ghost" type="button" data-slack-agent="clear-key"${disabled(dirty)}>Clear key</button>` : ""}</div>`,
  )}</form>`;
}

function verifySection(data: SlackModelView, view: SlackAgentState): string {
  const [state, text] = checkText(data, view.dirty);
  const activate = data.canActivate && !view.dirty && data.agent !== "api";
  return (
    settingsSection("Test and activate") +
    settingsRow(
      {
        label: "Last check",
        hint: "Test connection sends one synthetic tool request to the provider, billed to the saved key. Nothing from Slack is sent, and no other action calls the provider.",
      },
      `<p id="slack-agent-check" data-check-state="${state}" role="status">${esc(text)}</p><div class="row"><button class="btn" id="slack-agent-test" type="button" data-slack-agent="check"${disabled(view.dirty)}>Test connection</button></div>`,
    ) +
    settingsRow(
      {
        label: "Activation",
        hint: "Activate and Return to the runner only save the selected backend. Activate needs a passing check. Saving a draft change selects the runner again.",
      },
      `<div class="row"><button class="btn primary" id="slack-agent-activate" type="button" data-slack-agent="activate"${disabled(!activate)}>Activate API agent</button>${data.agent === "api" ? `<button class="btn" id="slack-agent-rollback" type="button" data-slack-agent="rollback">Return to the runner</button>` : ""}</div>`,
    )
  );
}

function channelSection(card: ChannelCard | undefined): string {
  if (!card) return "";
  const head = settingsSection("Channel access");
  if (card.error)
    return `${head}<p id="slack-agent-channel-state" class="settings-message err" role="alert">${esc(card.error)}</p>`;
  const integrations = routeHref({ view: "workspace", page: "integrations" });
  const install = settingsRow(
    { label: "Slack installation", hint: "Connect, reconnect or revoke Slack in Integrations." },
    `<p id="slack-agent-install" role="status">${card.installed ? `Installed in Slack team <span class="font-mono">${esc(card.installed.teamId)}</span>.` : "Slack isn't connected to this workspace."}</p><div class="row"><a class="btn" data-variant="ghost" href="${integrations}">Open Integrations</a></div>`,
  );
  const { channel, installed } = card;
  if (channel?.current) {
    const [bot, text] =
      card.bot === true
        ? ["present", "The Paws bot is in the channel."]
        : card.bot === false
          ? [
              "absent",
              "Slack refused the channel: the Paws bot isn't in it, or it is no longer an internal public channel. Invite the bot in Slack, then check again.",
            ]
          : ["unknown", "Not checked with Slack yet."];
    return `${head}${install}${settingsRow(
      { label: "Approved channel", hint: "Approved by an admin for this Slack installation." },
      `<p id="slack-agent-channel-state" data-channel-state="approved" role="status"><span class="font-mono">${esc(channel.channelId)}</span> is approved (revision ${channel.revision}).</p>`,
    )}${settingsRow(
      {
        label: "Paws bot",
        hint: "Asks Slack whether the bot is still in the channel. The approval doesn't change.",
      },
      `<p id="slack-agent-bot" data-bot-state="${bot}" role="status">${text}</p><div class="row"><button class="btn" id="slack-agent-bot-check" type="button" data-slack-agent="bot">Check with Slack</button></div>`,
    )}`;
  }
  if (!installed)
    return `${head}${install}<p id="slack-agent-channel-state" data-channel-state="none">Connect Slack before approving a channel.</p>`;
  const state = channel
    ? `<span class="font-mono">${esc(channel.channelId)}</span> was approved for an earlier Slack installation. Confirm it again or choose another channel.`
    : "No channel is approved. Invite the Paws bot to an internal public channel in Slack, then confirm the channel ID.";
  return `${head}${install}<form id="slack-agent-channel-form" novalidate>${settingsRow(
    {
      label: "Channel",
      controlId: "slack-agent-channel-id",
      hint: "The ID from the channel's details in Slack, such as C0123ABCD. Paws checks it with Slack before approving it.",
    },
    `<p id="slack-agent-channel-state" data-channel-state="${channel ? "stale" : "none"}" role="status">${state}</p><input id="slack-agent-channel-id" name="channelId" type="text" autocomplete="off" spellcheck="false" value="${esc(channel?.channelId ?? "")}"><div class="row"><button class="btn primary" type="submit">Confirm channel</button></div>`,
  )}</form>`;
}

const feedback = (error: string | null, notice: string | null) =>
  error
    ? `<p class="settings-message err" role="alert">${esc(error)}</p>`
    : `<p role="status">${esc(notice ?? "")}</p>`;

export function renderSlackAgentSettings(view: SlackAgentState): string {
  if (!settingsAreEditable()) return '<p class="sub">Only workspace admins can see this page.</p>';
  const { data } = view;
  if (!data)
    return `<div class="settings-message" role="${view.error ? "alert" : "status"}">${esc(view.error ?? "Loading the Slack agent…")}</div>${view.error ? '<div class="row"><button class="btn" type="button" data-slack-agent="reload">Try again</button></div>' : ""}`;
  return `${channelSection(view.channel)}${backendRow(data)}<form id="slack-agent-form" novalidate>${modelSection(data, view.choice)}</form>${keySection(data, view.dirty, (view.choice ?? data.provider ?? "") === (data.provider ?? ""))}${verifySection(data, view)}`;
}

export function renderSlackAgentChrome(view: SlackAgentState): string {
  if (!settingsAreEditable() || !view.data) return "";
  return saveBar(
    `<button class="btn primary" id="slack-agent-save" type="submit" form="slack-agent-form">Save draft</button><button class="btn" data-variant="ghost" type="reset" form="slack-agent-form"${disabled(!view.dirty)}>Cancel</button><div id="slack-agent-feedback">${feedback(view.error, view.notice)}</div>`,
  );
}

function slackAgentDraft(form: HTMLFormElement, revision: number): Record<string, unknown> {
  const field = (name: string) => form.querySelector<HTMLInputElement>(`[name="${name}"]`);
  const text = (name: string) => field(name)?.value.trim() ?? "";
  const checked = (name: string) => field(name)?.checked ?? false;
  return {
    expectedRevision: revision,
    provider: text("provider") || null,
    model: text("model") || null,
    privacyAcknowledged: checked("privacyAcknowledged"),
    zeroDataRetention: checked("zeroDataRetention"),
  };
}

const unchanged = (draft: Record<string, unknown>, { provider, model, privacy }: SlackModelView) =>
  draft.provider === provider &&
  draft.model === model &&
  draft.privacyAcknowledged === privacy.acknowledged &&
  draft.zeroDataRetention === (provider === "openrouter" && privacy.zeroDataRetention);

async function request<T>(engine: string, path: string, method: string, body?: unknown) {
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
  const data = (await response.json().catch(() => ({}))) as { error?: unknown };
  const { status } = response;
  const message = typeof data.error === "string" ? data.error : `Request failed (${status}).`;
  if (!response.ok) throw Object.assign(new Error(message), { status });
  return data as T;
}

const get = (target: string) => request<SlackModelView>(target, MODEL_PATH, "GET");
const channelOf = (target: string, method = "GET", channelId?: string) =>
  request<SlackChannelView>(
    target,
    CHANNEL_PATH,
    method,
    channelId === undefined ? undefined : { channelId },
  );
const send = (path: string, method: string, body: object) => (target: string) =>
  request<SlackModelView>(target, `${MODEL_PATH}${path}`, method, body);

const fresh = (): SlackAgentState => ({ data: null, error: null, notice: null, dirty: false });

export function createSlackAgentSettings(currentReader: () => string = workspaceReader) {
  let root: HTMLElement | null = null;
  let engine: string | null = null;
  let reader = "";
  let generation = 0;
  let busy = false;
  let view = fresh();
  let roleWatch: AbortController | null = null;

  const chrome = () => document.querySelector<HTMLElement>("#page-chrome");
  const paint = () => {
    if (!root?.isConnected) return;
    renderMarkup(root, renderSlackAgentSettings(view), { preserveEdits: false });
    const bar = chrome();
    if (bar) renderMarkup(bar, renderSlackAgentChrome(view));
  };
  const draftFields = () => [
    ...(root?.querySelectorAll<HTMLInputElement>("#slack-agent-form [name]") ?? []),
  ];
  const say = (error: string | null, notice: string | null) => {
    const target = document.querySelector("#slack-agent-feedback");
    if (target) renderMarkup(target, feedback(error, notice));
    else paint();
  };
  const run = async <T>(
    note: string,
    call: (engine: string) => Promise<T>,
    done: (result: T) => string | null,
    keepDraft = false,
  ) => {
    if (!engine || busy) return;
    const [started, target, focused] = [generation, engine, document.activeElement?.id];
    const all = document.querySelectorAll<HTMLButtonElement>(CONTROLS);
    const locked = [...all].filter((control) => !control.disabled);
    busy = true;
    root?.setAttribute("aria-busy", "true");
    for (const control of locked) control.disabled = true;
    Object.assign(view, { error: null, notice: null });
    say(null, note);
    try {
      const result = await call(target);
      if (started !== generation) return;
      const shown = keepDraft && view.dirty ? draftFields() : [];
      const kept = shown.map(({ value, checked }) => ({ value, checked }));
      if (!kept.length) Object.assign(view, { dirty: false, choice: undefined });
      view.notice = done(result);
      paint();
      draftFields().forEach((f, i) => Object.assign(f, kept[i]));
    } catch (error) {
      journalCaught(error, "slack-agent-settings.run", null);
      const latest =
        (error as { status?: number }).status === 409 && (await get(target).catch(() => null));
      if (started !== generation) return;
      view.error = error instanceof Error ? error.message : "The change could not be saved.";
      if (!latest) return say(view.error, null);
      Object.assign(view, { data: latest, dirty: false, choice: undefined });
      paint();
    } finally {
      if (started === generation) {
        busy = false;
        root?.removeAttribute("aria-busy");
        for (const control of locked) control.disabled = false;
        if (focused && !root?.contains(document.activeElement))
          root?.querySelector<HTMLElement>(`#${focused}`)?.focus();
      }
    }
  };
  const model = ({ key, check, ...rest }: SlackModelView, stale = false) => {
    const old = stale || !key.saved || (key.savedAt ?? 0) > (check.at ?? 0);
    if (check.state === "failed" && old) check.state = "outdated";
    return (view.data = { ...rest, key, check });
  };
  const load = () =>
    run(
      "Loading the Slack agent…",
      (target) =>
        Promise.all([
          get(target),
          channelOf(target).catch((error: Error): ChannelCard => {
            journalCaught(error, "slack-agent-settings.channel", null);
            return { installed: null, channel: null, error: error.message };
          }),
        ]),
      ([data, channel]) => (model(data), (view.channel = channel), null),
    );
  const checkBot = async (target: string): Promise<ChannelCard> => {
    const [shown, now] = [view.channel?.channel, await channelOf(target)];
    const same = now.channel?.current && now.channel.channelId === shown?.channelId;
    if (!same || now.channel?.revision !== shown?.revision) {
      view.channel = now;
      throw Object.assign(new Error("The channel changed in another tab."), { status: 409 });
    }
    // Paws approves the same channel again without a new revision; Slack checks the bot.
    return channelOf(target, "PUT", now.channel!.channelId).then(
      (data) => ({ ...data, bot: true }),
      (error: { status?: number }) => {
        if (error.status === 422) return { ...now, bot: false };
        throw error;
      },
    );
  };
  const revision = () => ({ expectedRevision: view.data?.revision ?? 0 });
  const reset = () => {
    generation += 1;
    busy = false;
    view = fresh();
  };

  const click = (event: Event) => {
    const button = (event.target as Element).closest<HTMLElement>("[data-slack-agent]");
    const action = button?.dataset.slackAgent;
    if (!action || !settingsAreEditable()) return;
    if (action === "reload") return void load();
    if (action === "bot")
      return void run(
        "Checking with Slack…",
        checkBot,
        (card) => ((view.channel = card), null),
        true,
      );
    if (action === "check")
      return void run(
        "Testing the connection…",
        async (target) => {
          const [shown, now] = [view.data, await get(target)];
          if (now.revision !== shown?.revision || now.key.revision !== shown.key.revision)
            throw Object.assign(new Error("Changed in another tab. Test again."), { status: 409 });
          return request<Checked>(target, `${MODEL_PATH}/check`, "POST", {});
        },
        (result) => (model(result.view), result.ok ? "The connection check passed." : null),
      ).then(() => {
        const next = root?.querySelector<HTMLButtonElement>("#slack-agent-activate");
        if (document.activeElement?.id === "slack-agent-test" && next && !next.disabled)
          next.focus();
      });
    const activation = (agent: "api" | "runner", note: string, done: string) =>
      run(
        note,
        send("/activation", "PUT", { ...revision(), agent }),
        (data) => (model(data), done),
        true,
      );
    if (action === "activate") {
      if (!confirm("Save the API agent as the selected backend? This only saves the selection."))
        return;
      return void activation("api", "Saving…", "Selected backend: API agent.");
    }
    if (action === "rollback")
      return void activation("runner", "Saving…", "Selected backend: Runner. Model settings kept.");
    if (action === "clear-key" && confirm("Clear the saved API key?"))
      void run(
        "Clearing the key…",
        send("/key", "DELETE", revision()),
        (data) => (model(data, true), "Key cleared. Selected backend: Runner."),
      );
  };

  const submit = (event: Event) => {
    const form = event.target as HTMLFormElement;
    if (!form.id.startsWith("slack-agent-")) return;
    event.preventDefault();
    if (!settingsAreEditable() || !view.data || busy) return;
    if (form.id === "slack-agent-channel-form") {
      const channelId = form.querySelector<HTMLInputElement>('[name="channelId"]')?.value.trim();
      if (!channelId) return say((view.error = "Enter the channel ID."), null);
      return void run(
        "Confirming the channel with Slack…",
        (target) => channelOf(target, "PUT", channelId),
        (card) => ((view.channel = { ...card, bot: true }), "Channel approved."),
        true,
      );
    }
    if (form.id === "slack-agent-form") {
      const body = slackAgentDraft(form, view.data.revision);
      if (unchanged(body, view.data)) {
        Object.assign(view, { dirty: false, error: null, notice: "No changes to save." });
        return paint();
      }
      return void run(
        "Saving the draft…",
        send("", "PUT", body),
        (data) => (model(data, true), "Draft saved. Test the connection before activating."),
      );
    }
    if (form.id === "slack-agent-key-form" && !view.dirty) {
      const input = form.querySelector<HTMLInputElement>('[name="key"]');
      const key = input?.value.trim() ?? "";
      if (key === "") return say((view.error = "Enter the API key."), null);
      input!.value = "";
      return void run(
        "Saving the key…",
        send("/key", "PUT", { ...revision(), key }),
        (data) => (model(data, true), "Key saved. Test the connection before activating."),
      );
    }
  };

  const edit = (event: Event) => {
    const field = event.target as HTMLSelectElement;
    const held = "#slack-agent-test, #slack-agent-activate";
    if (field.form?.id === "slack-agent-key-form")
      for (const button of root?.querySelectorAll<HTMLButtonElement>(held) ?? [])
        button.disabled = !!field.value || button.hasAttribute("data-off");
    if (field.form?.id !== "slack-agent-form") return;
    if (field.name === "provider" && event.type === "change")
      return (Object.assign(view, { dirty: true, choice: field.value }), paint());
    if (view.dirty) return;
    view.dirty = true;
    const check = root?.querySelector<HTMLElement>("#slack-agent-check");
    if (check && view.data)
      [check.dataset.checkState, check.textContent] = checkText(view.data, true);
    const locked =
      "[data-slack-agent]:not(#slack-agent-rollback, #slack-agent-bot-check), #slack-agent-key-form input, #slack-agent-key-form button";
    for (const control of root?.querySelectorAll(locked) ?? [])
      control.setAttribute("disabled", "");
    document.querySelector('[type="reset"][form="slack-agent-form"]')?.removeAttribute("disabled");
  };
  const cancel = (event: Event) => {
    if ((event.target as Element).id !== "slack-agent-form") return;
    event.preventDefault();
    Object.assign(view, {
      dirty: false,
      choice: undefined,
      notice: "Changes discarded.",
      error: null,
    });
    paint();
  };

  const shortcut = (event: KeyboardEvent) => {
    const form = root?.querySelector<HTMLFormElement>("#slack-agent-form");
    const { key, metaKey, ctrlKey } = event;
    if (!form?.isConnected || event.defaultPrevented || event.isComposing || event.repeat) return;
    if (event.altKey || event.shiftKey || document.querySelector("dialog[open]")) return;
    const save = key.toLowerCase() === "s" && (metaKey || ctrlKey);
    const focus = document.activeElement;
    const discard = key === "Escape" && !metaKey && !ctrlKey && view.dirty && form.contains(focus);
    if (!save && !discard) return;
    event.preventDefault();
    if (discard) form.reset();
    else if (!busy)
      (focus?.closest<HTMLFormElement>("#slack-agent-key-form") ?? form).requestSubmit();
  };
  const LISTENERS = Object.entries({ click, submit, input: edit, change: edit, reset: cancel });

  return {
    mount(next: HTMLElement | null, nextEngine: string | null) {
      const nextReader = currentReader();
      if (root === next && engine === nextEngine && reader === nextReader) return;
      reset();
      for (const [type, listener] of LISTENERS) root?.removeEventListener(type, listener);
      document.removeEventListener("keydown", shortcut);
      if (!next) {
        if (chrome()?.querySelector('[form="slack-agent-form"]')) renderMarkup(chrome()!, "");
        return void ((root = null), roleWatch?.abort());
      }
      document.addEventListener("keydown", shortcut);
      root = next;
      engine = nextEngine;
      reader = nextReader;
      for (const [type, listener] of LISTENERS) root.addEventListener(type, listener);
      roleWatch?.abort();
      roleWatch = new AbortController();
      onSettingsRoleChange(() => {
        if (!root?.isConnected) return;
        reset();
        paint();
        if (settingsAreEditable()) void load();
      }, roleWatch.signal);
      if (!engine) view.error = "Connect to your Paws dashboard to set up the Slack agent.";
      paint();
      if (engine && settingsAreEditable()) void load();
    },
  };
}

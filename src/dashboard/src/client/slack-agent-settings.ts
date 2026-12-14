import { journalCaught } from "../journal";
import { readCsrfToken } from "./csrf";
import { esc } from "./format";
import { onSettingsRoleChange, settingsAreEditable } from "./settings-pages";
import { renderMarkup } from "./theme";
import { saveBar, settingsChoice, settingsRow, settingsSection } from "./ui/design-markup";
import { workspaceReader } from "./workspace";

type Provider = { id: string; label: string; endpoint: string; privacy: string };
type Limits = Record<string, number>;
export type SlackModelView = {
  revision: number;
  agent: "runner" | "api";
  effectiveAgent: "runner" | "api";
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
export type SlackAgentState = {
  data: SlackModelView | null;
  error: string | null;
  notice: string | null;
  dirty: boolean;
  choice?: string;
};

const MODEL_PATH = "/api/settings/slack-model";

const when = (at: number | null) => (at === null ? "" : new Date(at).toLocaleString());
const disabled = (on: boolean) => (on ? " disabled" : "");

function backendRow(data: SlackModelView): string {
  const api = data.effectiveAgent === "api";
  const waiting = data.agent === "api" && !api;
  const label = data.providers.find((p) => p.id === data.provider)?.label ?? data.provider;
  const text = api
    ? `${esc(label ?? "")} ${esc(data.model ?? "")} answers. Coding work still runs on your runners.`
    : waiting
      ? "The API agent was selected, but its check no longer matches the settings, so Slack chat stays on the runner until it passes again."
      : "Slack chat runs on your paired runners, as before.";
  return settingsRow(
    {
      label: "Current backend",
      hint: "Which agent answers new Slack chat in the approved channel.",
    },
    `<p id="slack-agent-backend" role="status"><strong>${api ? "API agent" : "Runner"}.</strong> ${text}</p>`,
  );
}

function checkText(data: SlackModelView, dirty: boolean): [string, string] {
  if (dirty)
    return ["outdated", "Unsaved changes. Save the draft, then test the connection again."];
  const { state, at, message } = data.check;
  if (state === "passed") return ["passed", `Passed ${when(at)}.`];
  if (state === "failed") return ["failed", `Failed ${when(at)}. ${message ?? ""}`];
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
      {
        label: "Model",
        controlId: "slack-agent-model",
        hint: "A tool-capable model ID exactly as the provider lists it.",
      },
      `<input id="slack-agent-model" name="model" type="text" autocomplete="off" spellcheck="false" value="${same ? esc(data.model ?? "") : ""}">`,
    ) +
    settingsRow(
      { label: "Data sent and billing", hint: terms },
      settingsChoice({
        kind: "checkbox",
        name: "privacyAcknowledged",
        label: "Send Slack chat to this provider",
        hint: "Questions, thread history and approved shared reads go to the provider, billed to the key's account.",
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

function keySection(data: SlackModelView, dirty: boolean): string {
  const state = data.key.saved
    ? `Saved ${esc(when(data.key.savedAt))} (revision ${data.key.revision}). Paws never shows it again.`
    : "No key saved.";
  const off = dirty || data.provider === null;
  return `<form id="slack-agent-key-form" novalidate>${settingsRow(
    {
      label: "API key",
      controlId: "slack-agent-key",
      hint: "Write-only. Stored sealed for this workspace and bound to the saved provider. Save the draft before changing the key.",
    },
    `<p id="slack-agent-key-state" role="status">${state}</p><input id="slack-agent-key" name="key" type="password" autocomplete="off" spellcheck="false" aria-describedby="slack-agent-key-state"${disabled(off)}><div class="row"><button class="btn" type="submit"${disabled(off)}>${data.key.saved ? "Replace key" : "Save key"}</button>${data.key.saved ? `<button class="btn" data-variant="ghost" type="button" data-slack-agent="clear-key"${disabled(dirty)}>Clear key</button>` : ""}</div>`,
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
        hint: "Test connection sends one synthetic tool request to the provider. Nothing from Slack is sent, and no other action calls the provider.",
      },
      `<p id="slack-agent-check" data-check-state="${state}" role="status">${esc(text)}</p><div class="row"><button class="btn" id="slack-agent-test" type="button" data-slack-agent="check"${disabled(view.dirty)}>Test connection</button></div>`,
    ) +
    settingsRow(
      {
        label: "Activation",
        hint: "Activating switches new chat in the approved channel to the API agent. Saving any change returns Slack to the runner until you test and activate again.",
      },
      `<div class="row"><button class="btn primary" id="slack-agent-activate" type="button" data-slack-agent="activate"${disabled(!activate)}>Activate API agent</button>${data.agent === "api" ? `<button class="btn" id="slack-agent-rollback" type="button" data-slack-agent="rollback">Return to the runner</button>` : ""}</div>`,
    )
  );
}

function accessRow(): string {
  return (
    settingsSection("Channel access") +
    settingsRow(
      { label: "Who can ask", hint: "Direct messages keep their current sign-in." },
      "<p>Everyone in the channel approved for Slack chat can ask Paws without a Paws account. Activating the agent grants no tools; shared tools are granted separately.</p>",
    )
  );
}

const feedback = (error: string | null, notice: string | null) =>
  error
    ? `<p class="settings-message err" role="alert">${esc(error)}</p>`
    : `<p class="settings-message" role="status">${esc(notice ?? "")}</p>`;

export function renderSlackAgentSettings(view: SlackAgentState): string {
  if (!settingsAreEditable()) return '<p class="sub">Only workspace admins can see this page.</p>';
  const { data } = view;
  if (!data)
    return `<div class="settings-message" role="${view.error ? "alert" : "status"}">${esc(view.error ?? "Loading the Slack agent…")}</div>${view.error ? '<div class="row"><button class="btn" type="button" data-slack-agent="reload">Try again</button></div>' : ""}`;
  return `${backendRow(data)}<form id="slack-agent-form" novalidate><fieldset id="slack-agent-fields" class="contents">${modelSection(data, view.choice)}</fieldset></form>${keySection(data, view.dirty)}${verifySection(data, view)}${accessRow()}${saveBar(`<button class="btn primary" id="slack-agent-save" type="submit" form="slack-agent-form">Save draft</button><button class="btn" data-variant="ghost" type="reset" form="slack-agent-form"${disabled(!view.dirty)}>Cancel</button><div id="slack-agent-feedback">${feedback(view.error, view.notice)}</div>`)}`;
}

function slackAgentDraft(form: HTMLFormElement, revision: number): Record<string, unknown> {
  const field = (name: string) =>
    form.querySelector<HTMLInputElement | HTMLSelectElement>(`[name="${name}"]`);
  const text = (name: string) => field(name)?.value.trim() ?? "";
  const checked = (name: string) => (field(name) as HTMLInputElement | null)?.checked ?? false;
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

const fresh = (): SlackAgentState => ({ data: null, error: null, notice: null, dirty: false });

export function createSlackAgentSettings(currentReader: () => string = workspaceReader) {
  let root: HTMLElement | null = null;
  let engine: string | null = null;
  let reader = "";
  let generation = 0;
  let busy = false;
  let view = fresh();
  let roleWatch: AbortController | null = null;

  const paint = () => {
    if (root?.isConnected)
      renderMarkup(root, renderSlackAgentSettings(view), { preserveEdits: false });
  };
  const say = (error: string | null, notice: string | null) => {
    const target = root?.querySelector("#slack-agent-feedback");
    if (target) renderMarkup(target, feedback(error, notice));
    else paint();
  };
  const run = async <T>(
    note: string,
    call: (engine: string) => Promise<T>,
    done: (result: T) => string | null,
  ) => {
    if (!engine || busy) return;
    const [started, target, focused] = [generation, engine, document.activeElement?.id];
    const fields = root?.querySelector("#slack-agent-fields");
    busy = true;
    root?.setAttribute("aria-busy", "true");
    fields?.setAttribute("disabled", "");
    Object.assign(view, { error: null, notice: null });
    say(null, note);
    try {
      const result = await call(target);
      if (started !== generation) return;
      Object.assign(view, { notice: done(result), dirty: false, choice: undefined });
      paint();
    } catch (error) {
      journalCaught(error, "slack-agent-settings.run", null);
      const latest =
        (error as { status?: number }).status === 409 &&
        (await request<SlackModelView>(target, MODEL_PATH, "GET").catch(() => null));
      if (started !== generation) return;
      view.error = error instanceof Error ? error.message : "The change could not be saved.";
      if (latest) Object.assign(view, { data: latest, dirty: false, choice: undefined });
      if (latest) paint();
      else say(view.error, null);
    } finally {
      if (started === generation) {
        busy = false;
        root?.removeAttribute("aria-busy");
        fields?.removeAttribute("disabled");
        if (focused && !root?.contains(document.activeElement))
          root?.querySelector<HTMLElement>(`#${focused}`)?.focus();
      }
    }
  };
  const model = (data: SlackModelView) => (view.data = data);
  const retest = (data: SlackModelView) => {
    if (data.check.state === "failed") data.check.state = "outdated";
    return model(data);
  };
  const load = () =>
    run(
      "Loading the Slack agent…",
      (target) => request<SlackModelView>(target, MODEL_PATH, "GET"),
      (data) => (model(data), null),
    );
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
    if (action === "check")
      return void run(
        "Testing the connection…",
        (target) =>
          request<{ ok: boolean; view: SlackModelView }>(target, `${MODEL_PATH}/check`, "POST", {}),
        (result) => (model(result.view), result.ok ? "The connection check passed." : null),
      ).then(() => {
        const next = root?.querySelector<HTMLButtonElement>("#slack-agent-activate");
        if (document.activeElement?.id === "slack-agent-test" && next && !next.disabled)
          next.focus();
      });
    const activation = (agent: "api" | "runner", note: string, done: string) =>
      run(
        note,
        (target) =>
          request<SlackModelView>(target, `${MODEL_PATH}/activation`, "PUT", {
            ...revision(),
            agent,
          }),
        (data) => (model(data), done),
      );
    if (action === "activate") {
      if (!confirm("Answer new Slack chat with the API agent? Each reply is billed to your key."))
        return;
      return void activation("api", "Activating…", "New Slack chat now uses the API agent.");
    }
    if (action === "rollback")
      return void activation(
        "runner",
        "Returning to the runner…",
        "New Slack chat uses the runner again. Your model settings are kept.",
      );
    if (action === "clear-key" && confirm("Clear the saved API key?"))
      void run(
        "Clearing the key…",
        (target) => request<SlackModelView>(target, `${MODEL_PATH}/key`, "DELETE", revision()),
        (data) => (model(data), "Key cleared. Slack chat uses the runner."),
      );
  };

  const submit = (event: Event) => {
    const form = event.target as HTMLFormElement;
    if (!form.id.startsWith("slack-agent-")) return;
    event.preventDefault();
    if (!settingsAreEditable() || !view.data || busy) return;
    if (form.id === "slack-agent-form") {
      const body = slackAgentDraft(form, view.data.revision);
      if (unchanged(body, view.data)) {
        Object.assign(view, { dirty: false, error: null, notice: "No changes to save." });
        return paint();
      }
      return void run(
        "Saving the draft…",
        (target) => request<SlackModelView>(target, MODEL_PATH, "PUT", body),
        (data) => (retest(data), "Draft saved. Test the connection before activating."),
      );
    }
    if (form.id === "slack-agent-key-form" && !view.dirty) {
      const input = form.querySelector<HTMLInputElement>('[name="key"]');
      const key = input?.value.trim() ?? "";
      if (key === "") return say((view.error = "Enter the API key."), null);
      input!.value = "";
      return void run(
        "Saving the key…",
        (target) =>
          request<SlackModelView>(target, `${MODEL_PATH}/key`, "PUT", { ...revision(), key }),
        (data) => (retest(data), "Key saved. Test the connection before activating."),
      );
    }
  };

  const edited = (event: Event) => {
    const field = event.target as HTMLSelectElement;
    if (field.form?.id !== "slack-agent-form") return;
    if (field.name === "provider" && event.type === "change")
      return (Object.assign(view, { dirty: true, choice: field.value }), paint());
    if (view.dirty) return;
    view.dirty = true;
    const check = root?.querySelector<HTMLElement>("#slack-agent-check");
    if (check && view.data)
      [check.dataset.checkState, check.textContent] = checkText(view.data, true);
    const locked =
      "[data-slack-agent]:not(#slack-agent-rollback), #slack-agent-key-form input, #slack-agent-key-form button";
    for (const control of root?.querySelectorAll(locked) ?? [])
      control.setAttribute("disabled", "");
    root?.querySelector('[type="reset"][form="slack-agent-form"]')?.removeAttribute("disabled");
  };
  const cancelled = (event: Event) => {
    if ((event.target as Element).id !== "slack-agent-form") return;
    event.preventDefault();
    const discarded = { dirty: false, choice: undefined, notice: "Changes discarded." };
    Object.assign(view, { ...discarded, error: null });
    paint();
  };

  const LISTENERS: [string, (event: Event) => void][] = [
    ["click", click],
    ["submit", submit],
    ["input", edited],
    ["change", edited],
    ["reset", cancelled],
  ];

  return {
    mount(next: HTMLElement, nextEngine: string | null) {
      const nextReader = currentReader();
      if (root === next && engine === nextEngine && reader === nextReader) return;
      reset();
      for (const [type, listener] of LISTENERS) root?.removeEventListener(type, listener);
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

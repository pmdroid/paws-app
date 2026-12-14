import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { unmountReactRoots } from "./react-roots";
import { setSettingsAdmin } from "./settings-pages";
import { createSlackAgentSettings, type SlackModelView } from "./slack-agent-settings";

const ENGINE = "http://127.0.0.1:8787";
const PROVIDERS = [
  { id: "anthropic", label: "Anthropic", endpoint: "https://a", privacy: "Anthropic terms." },
  { id: "openai", label: "OpenAI", endpoint: "https://o", privacy: "OpenAI terms." },
];

type Server = {
  revision: number;
  agent: "runner" | "api";
  provider: string | null;
  model: string | null;
  acknowledged: boolean;
  key: { value: string; provider: string; revision: number } | null;
  checked: string | null;
  check: { at: number; failure: string | null } | null;
};

type Slack = {
  installed: boolean;
  channel: string | null;
  generation: number;
  bot: boolean;
  revision: number;
  hold?: Promise<unknown>;
  down?: string[];
};

let server: Server;
let slack: Slack;
let calls: { method: string; path: string; body: Record<string, unknown> | null }[];
let window: Window;
const realFetch = globalThis.fetch;
const realConfirm = globalThis.confirm;
const saved = new Map<string, unknown>();
const GLOBALS = ["window", "document", "Element", "HTMLElement", "Event"] as const;

const stamp = () => `${server.revision}:${server.provider}:${server.model}:${server.key?.revision}`;
function view(): SlackModelView {
  const [c, passed] = [server.check, server.check?.failure === null && server.checked === stamp()];
  return {
    revision: server.revision,
    agent: server.agent,
    provider: server.provider,
    model: server.model,
    endpoint: null,
    limits: { timeoutMs: 6000, requestsPerHour: 60 },
    privacy: { acknowledged: server.acknowledged, zeroDataRetention: false, terms: null },
    key: { saved: !!server.key, revision: server.key?.revision ?? null, savedAt: 1 },
    check: {
      state: c?.failure ? "failed" : passed ? "passed" : c ? "outdated" : "never",
      at: c?.at ?? null,
      failure: c?.failure ?? null,
      message: c?.failure ? "The provider is limiting requests." : null,
    },
    canActivate: passed,
    providers: PROVIDERS,
  };
}

async function channel(method: string, body: Record<string, unknown> | null) {
  await slack.hold;
  if (slack.down?.includes(method))
    return Response.json({ error: "Slack could not be reached. Try again." }, { status: 502 });
  const installed = slack.installed ? { teamId: "T1" } : null;
  const current = () => slack.generation === 2;
  if (method === "PUT") {
    const same = slack.channel === body!.channelId && current();
    if (!installed) return Response.json({ error: "Connect Slack first." }, { status: 409 });
    if (slack.channel && current() && !same)
      return Response.json({ error: "Another channel is already approved." }, { status: 409 });
    if (!slack.bot) return Response.json({ error: "Invite the bot first." }, { status: 422 });
    if (!same) Object.assign(slack, { channel: body!.channelId, generation: 2 });
    if (!same) slack.revision += 1;
  }
  const bound = slack.channel && {
    teamId: "T1",
    channelId: slack.channel,
    revision: slack.revision,
  };
  return Response.json({ installed, channel: bound && { ...bound, current: current() } });
}

function handle(method: string, path: string, body: Record<string, unknown> | null): unknown {
  if (path === "/api/settings/slack-model" && method === "PUT") {
    if (body!.provider !== server.provider && server.key?.provider !== body!.provider)
      server.key = null;
    Object.assign(server, {
      provider: body!.provider,
      model: body!.model,
      acknowledged: body!.privacyAcknowledged,
      agent: "runner",
      revision: server.revision + 1,
    });
  }
  if (path === "/api/settings/slack-model/key") {
    const revision = (server.key?.revision ?? 0) + 1;
    server.key =
      method === "DELETE" ? null : { value: `${body!.key}`, provider: server.provider!, revision };
    if (method === "DELETE") server.agent = "runner";
  }
  if (path === "/api/settings/slack-model/check") {
    const failure = server.key?.value === "sk-ant-limited" ? "rate_limited" : null;
    server.check = { at: Date.UTC(2026, 11, 14), failure };
    server.checked = failure === null ? stamp() : null;
    if (failure) server.agent = "runner";
    return { ok: failure === null, failure, message: null, view: view() };
  }
  if (path === "/api/settings/slack-model/activation") server.agent = body!.agent as never;
  return view();
}

beforeEach(() => {
  setSettingsAdmin(true);
  window = new Window({ url: `${ENGINE}/dashboard/workspace/slack-agent` });
  for (const name of GLOBALS) {
    saved.set(name, (globalThis as Record<string, unknown>)[name]);
    (globalThis as Record<string, unknown>)[name] =
      name === "window" ? window : (window as unknown as Record<string, unknown>)[name];
  }
  window.document.head.innerHTML = '<meta name="paws-csrf" content="token-1">';
  window.document.body.innerHTML = '<div id="page-chrome"></div>';
  globalThis.confirm = () => true;
  const empty = { provider: null, model: null, key: null, checked: null, check: null };
  server = { ...empty, revision: 0, agent: "runner", acknowledged: false };
  slack = { installed: true, channel: null, generation: 2, bot: true, revision: 0 };
  calls = [];
  globalThis.fetch = (async (url: URL | string, init: RequestInit = {}) => {
    const method = init.method ?? "GET";
    const path = new URL(String(url)).pathname;
    const body = init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
    calls.push({ method, path, body });
    if (body && "expectedRevision" in body && body.expectedRevision !== server.revision)
      return Response.json({ error: "Changed in another tab." }, { status: 409 });
    if (path === "/api/workspaces/slack/channel") return channel(method, body);
    if (body?.model === "bad id")
      return Response.json({ error: "Unknown model ID." }, { status: 400 });
    return Response.json(handle(method, path, body));
  }) as typeof fetch;
});

afterEach(async () => {
  setSettingsAdmin(false);
  await unmountReactRoots();
  globalThis.fetch = realFetch;
  globalThis.confirm = realConfirm;
  for (const [name, value] of saved) (globalThis as Record<string, unknown>)[name] = value;
  saved.clear();
  await window.happyDOM.close();
});

async function until(ready: () => boolean) {
  while (!ready()) await new Promise((resolve) => setTimeout(resolve, 0));
}

async function mounted(reader = () => "admin@w1") {
  const root = window.document.createElement("div") as unknown as HTMLElement;
  root.id = "slack-agent-settings";
  window.document.body.appendChild(root as never);
  const page = createSlackAgentSettings(reader);
  page.mount(root, ENGINE);
  await until(() => root.querySelector("#slack-agent-form") !== null);
  const $ = <T extends Element = HTMLElement>(selector: string) =>
    window.document.querySelector(selector) as unknown as T;
  const idle = () =>
    until(() => !root.hasAttribute("aria-busy") && !root.querySelector("[aria-busy]"));
  const fire = (target: Element, type: string) =>
    target.dispatchEvent(new window.Event(type, { bubbles: true, cancelable: true }) as never);
  const click = (action: string) => ($(`[data-slack-agent="${action}"]`).click(), idle());
  const submit = (form: string) => (fire($(form), "submit"), idle());
  const set = (selector: string, value: string) => {
    const field = $<HTMLInputElement>(selector);
    field.value = value;
    fire(field, "input");
  };
  const draft = async (provider: string, model: string) => {
    set("#slack-agent-provider", provider);
    fire($("#slack-agent-provider"), "change");
    set("#slack-agent-model", model);
    $<HTMLInputElement>('[name="privacyAcknowledged"]').checked = true;
    await submit("#slack-agent-form");
  };
  const saveKey = (key: string) => (set("#slack-agent-key", key), submit("#slack-agent-key-form"));
  const press = (key: string, ctrlKey = false) => {
    $("#slack-agent-model").focus();
    const event = new window.KeyboardEvent("keydown", { key, ctrlKey, bubbles: true });
    $("#slack-agent-model").dispatchEvent(event as never);
  };
  return { root, page, $, click, submit, set, draft, saveKey, fire, press };
}

const sent = (path: string) => calls.filter((call) => call.path === path && call.method !== "GET");

test("first setup, replace, verify, activate and roll back send data only on Test connection", async () => {
  const { root, $, click, draft, saveKey, set } = await mounted();
  expect($("#slack-agent-backend").textContent).toContain("Runner");
  expect($<HTMLButtonElement>('[data-slack-agent="activate"]').disabled).toBe(true);

  await draft("anthropic", "claude-sonnet-5-5");
  expect(sent("/api/settings/slack-model")[0]!.body).toEqual({
    expectedRevision: 0,
    provider: "anthropic",
    model: "claude-sonnet-5-5",
    privacyAcknowledged: true,
    zeroDataRetention: false,
  });
  expect(root.querySelector('[name="zeroDataRetention"]')).toBeNull();
  await saveKey("sk-ant-first-key");
  expect($("#slack-agent-key-state").textContent).toContain("revision 1");
  expect($<HTMLInputElement>("#slack-agent-key").value).toBe("");
  expect(root.innerHTML).not.toContain("sk-ant-first-key");
  await saveKey("sk-ant-limited");
  expect(sent("/api/settings/slack-model/key").at(-1)!.body?.key).toBe("sk-ant-limited");
  expect(sent("/api/settings/slack-model/check")).toHaveLength(0);

  await click("check");
  expect($("#slack-agent-check").dataset.checkState).toBe("failed");
  expect($("#slack-agent-check").textContent).toContain("limiting requests");
  expect($<HTMLButtonElement>('[data-slack-agent="activate"]').disabled).toBe(true);

  await saveKey("sk-ant-good-key");
  expect($("#slack-agent-check").dataset.checkState).toBe("outdated");
  $("#slack-agent-test").focus();
  await click("check");
  expect(window.document.activeElement?.id).toBe("slack-agent-activate");
  expect($("#slack-agent-check").dataset.checkState).toBe("passed");

  $<HTMLButtonElement>("#slack-agent-activate").click();
  const controls = [...root.querySelectorAll<HTMLButtonElement>("button, input, select")];
  expect(controls.every((control) => control.disabled)).toBe(true);
  await until(() => !root.hasAttribute("aria-busy"));
  expect(sent("/api/settings/slack-model/activation").at(-1)!.body!.agent).toBe("api");
  expect($("#slack-agent-backend").textContent).toBe(
    "Selected backend: API agent (Anthropic claude-sonnet-5-5).",
  );
  server.revision += 1;
  await click("rollback");
  expect($('[role="alert"]').textContent).toBe("Changed in another tab.");
  set("#slack-agent-model", "claude-opus-5-5");
  await click("rollback");
  expect(sent("/api/settings/slack-model/activation").at(-1)!.body!.agent).toBe("runner");
  expect($<HTMLInputElement>("#slack-agent-model").value).toBe("claude-opus-5-5");
  expect($("#slack-agent-backend").textContent).toContain("Runner");
  expect(root.querySelector("[data-slack-agent=rollback]")).toBeNull();
  expect(sent("/api/settings/slack-model/check")).toHaveLength(2);
});

test("an edit invalidates the shown check until the draft is saved and tested again", async () => {
  const { $, click, draft, saveKey, set, press } = await mounted();
  await draft("anthropic", "claude-sonnet-5-5");
  await saveKey("sk-ant-good-key");
  server.revision += 1;
  await click("check");
  expect($('[role="alert"]').textContent).toBe("Changed in another tab. Test again.");
  await click("check");
  expect($<HTMLButtonElement>('[data-slack-agent="activate"]').disabled).toBe(false);
  set("#slack-agent-key", "sk-ant-typed");
  expect($<HTMLButtonElement>("#slack-agent-test").disabled).toBe(true);
  expect($<HTMLButtonElement>("#slack-agent-activate").disabled).toBe(true);
  set("#slack-agent-key", "");
  expect($<HTMLButtonElement>("#slack-agent-activate").disabled).toBe(false);

  set("#slack-agent-model", "claude-opus-5-5");
  expect($("#slack-agent-check").dataset.checkState).toBe("outdated");
  expect($<HTMLButtonElement>('[data-slack-agent="check"]').disabled).toBe(true);
  expect($<HTMLButtonElement>('[data-slack-agent="activate"]').disabled).toBe(true);
  expect($<HTMLInputElement>("#slack-agent-key").disabled).toBe(true);
  set("#slack-agent-model", "claude-sonnet-5-5");
  press("s", true);
  await until(() => $("#slack-agent-feedback").textContent === "No changes to save.");
  expect(sent("/api/settings/slack-model")).toHaveLength(1);
  expect($<HTMLButtonElement>('[data-slack-agent="activate"]').disabled).toBe(false);
  set("#slack-agent-model", "claude-opus-5-5");

  press("Escape");
  await until(() => $("#slack-agent-feedback").textContent === "Changes discarded.");
  expect($<HTMLInputElement>("#slack-agent-model").value).toBe("claude-sonnet-5-5");
  expect($("#slack-agent-check").dataset.checkState).toBe("passed");

  await draft("anthropic", "claude-opus-5-5");
  expect($("#slack-agent-check").dataset.checkState).toBe("outdated");
  expect(sent("/api/settings/slack-model/check")).toHaveLength(1);
});

test("clearing the key and changing the provider keep the runner and other settings", async () => {
  const { $, click, draft, saveKey, set, submit, fire } = await mounted();
  await draft("anthropic", "claude-sonnet-5-5");
  await saveKey("sk-ant-good-key");
  set("#slack-agent-provider", "openai");
  fire($("#slack-agent-provider"), "change");
  expect($<HTMLInputElement>("#slack-agent-model").value).toBe("");
  expect($<HTMLInputElement>('[name="privacyAcknowledged"]').checked).toBe(false);
  expect($("#slack-agent-key-state").textContent).toContain("No key for this provider");
  fire($("#slack-agent-form"), "reset");
  await click("clear-key");
  expect(sent("/api/settings/slack-model/key").at(-1)!.method).toBe("DELETE");
  expect($("#slack-agent-key-state").textContent).toBe("No key saved.");

  set("#slack-agent-key", "");
  await submit("#slack-agent-key-form");
  expect($('[role="alert"]').textContent).toBe("Enter the API key.");
  expect(sent("/api/settings/slack-model/key")).toHaveLength(2);

  await draft("openai", "bad id");
  expect($('[role="alert"]').textContent).toBe("Unknown model ID.");
  expect($<HTMLSelectElement>("#slack-agent-provider").value).toBe("openai");
  expect($<HTMLInputElement>('[name="privacyAcknowledged"]').checked).toBe(true);
  await draft("openai", "gpt-5");
  const touched = new Set(
    calls.map((call) => call.path).filter((path) => !path.includes("/slack/")),
  );
  expect(touched).toEqual(new Set(["/api/settings/slack-model", "/api/settings/slack-model/key"]));
  expect($("#slack-agent-backend").textContent).toContain("Runner");
});

test("a workspace or role change clears the form and the key field", async () => {
  let reader = "admin@w1";
  const { root, page, $, set } = await mounted(() => reader);
  set("#slack-agent-key", "sk-ant-typed-not-saved");
  reader = "admin@w2";
  page.mount(root, ENGINE);
  await until(() => root.querySelector("#slack-agent-form") !== null);
  expect($<HTMLInputElement>("#slack-agent-key").value).toBe("");
  setSettingsAdmin(false);
  expect(root.textContent).toBe("Only workspace admins can see this page.");
});

const channelPuts = () => sent("/api/workspaces/slack/channel");

test("an existing approved channel shows without an approval step and checks the bot on request", async () => {
  Object.assign(slack, { channel: "C0CHECKOUT", revision: 1 });
  const { root, $, click, set } = await mounted();
  await until(() => $("#slack-channel-approved") !== null);
  expect($("#slack-channel-approved").textContent).toBe("Channel C0CHECKOUT is approved.");
  expect($("#slack-channel-bot").dataset.bot).toBe("unknown");
  expect(root.querySelector("#slack-agent-channel-form")).toBeNull();
  expect(channelPuts()).toHaveLength(0);
  expect(root.textContent).toContain("without a Paws account");
  expect(root.textContent).toContain("Selecting a backend grants no tools");

  set("#slack-agent-model", "claude-opus-5-5");
  set("#slack-agent-key", "sk-ant-typed-not-saved");
  await click("channel-check");
  expect($("#slack-channel-bot").dataset.bot).toBe("present");
  expect($<HTMLInputElement>("#slack-agent-model").value).toBe("claude-opus-5-5");
  expect($<HTMLInputElement>("#slack-agent-key").value).toBe("sk-ant-typed-not-saved");
  expect(channelPuts().map((call) => call.body)).toEqual([{ channelId: "C0CHECKOUT" }]);
  expect(slack.revision).toBe(1);
});

test("the model settings show before the channel read finishes", async () => {
  let release = () => {};
  slack.hold = new Promise<void>((resolve) => (release = resolve));
  const { root, $ } = await mounted();
  expect(root.querySelector("#slack-agent-form")).not.toBeNull();
  await until(() => $("#slack-agent-channel").hasAttribute("aria-busy"));
  expect($("#slack-channel-install").textContent).toBe("Reading channel access…");
  expect($<HTMLInputElement>("#slack-agent-model").disabled).toBe(false);
  release();
  await until(() => $("#slack-channel-id") !== null);
});

test("a removed bot shows as missing until it is invited again", async () => {
  Object.assign(slack, { channel: "C0CHECKOUT", bot: false, revision: 1 });
  const { root, $, click } = await mounted();
  await until(() => $("#slack-channel-bot") !== null);
  await click("channel-check");
  expect($("#slack-channel-bot").dataset.bot).toBe("missing");
  expect($("#slack-channel-bot").textContent).toContain("Invite the bot in Slack");
  expect(root.querySelector("#slack-channel-error")).toBeNull();
  slack.bot = true;
  await click("channel-check");
  expect($("#slack-channel-bot").dataset.bot).toBe("present");
});

test("checking the bot after a revoke elsewhere approves nothing", async () => {
  Object.assign(slack, { channel: "C0CHECKOUT", revision: 1 });
  const { $, click } = await mounted();
  await until(() => $("#slack-channel-bot") !== null);
  Object.assign(slack, { channel: null, revision: 2 });
  await click("channel-check");
  expect(channelPuts()).toHaveLength(0);
  expect(slack.channel).toBeNull();
  expect($("#slack-channel-id")).not.toBeNull();
  expect($("#slack-channel-error").textContent).toContain("changed in another session");
});

test("a confirm refused because another admin approved a channel shows the current approval", async () => {
  const { $, set, submit } = await mounted();
  await until(() => $("#slack-channel-id") !== null);
  Object.assign(slack, { channel: "C0OTHER", revision: 1 });
  set("#slack-channel-id", "C0SUPPORT");
  await submit("#slack-agent-channel-form");
  expect($("#slack-channel-approved").textContent).toBe("Channel C0OTHER is approved.");
  expect($("#slack-channel-error").textContent).toBe("Another channel is already approved.");
});

test("with no channel bound an admin confirms one, and Slack's refusal keeps the typed ID", async () => {
  slack.bot = false;
  const { $, set, submit } = await mounted();
  await until(() => $("#slack-channel-id") !== null);
  expect($("#slack-channel-install").textContent).toBe(
    "Paws has a saved installation for Slack team T1.",
  );
  expect($("#slack-channel-live").dataset.live).toBe("unknown");
  set("#slack-channel-id", "C0SUPPORT");
  await submit("#slack-agent-channel-form");
  expect($("#slack-channel-error").textContent).toBe("Invite the bot first.");
  expect($<HTMLInputElement>("#slack-channel-id").value).toBe("C0SUPPORT");

  slack.bot = true;
  await submit("#slack-agent-channel-form");
  expect($("#slack-channel-approved").textContent).toBe("Channel C0SUPPORT is approved.");
  expect($("#slack-channel-bot").dataset.bot).toBe("present");
  expect(slack.revision).toBe(1);
  expect(channelPuts().map((call) => call.body!.channelId)).toEqual(["C0SUPPORT", "C0SUPPORT"]);
});

test("a binding from an earlier install asks for confirmation; no install links to Slack setup", async () => {
  Object.assign(slack, { channel: "C0OLD", generation: 1 });
  const first = await mounted();
  await until(() => first.$("#slack-channel-id") !== null);
  expect(first.$<HTMLInputElement>("#slack-channel-id").value).toBe("C0OLD");
  expect(first.root.textContent).toContain("approved for an earlier Slack installation");
  expect(channelPuts()).toHaveLength(0);
  first.page.mount(null, ENGINE);
  first.root.remove();

  Object.assign(slack, { installed: false, channel: null });
  const { $ } = await mounted();
  await until(() => $("#slack-channel-id") !== null);
  expect($<HTMLInputElement>("#slack-channel-id").disabled).toBe(true);
  expect($('a[href$="/workspace/integrations"]').textContent).toBe("Connect Slack");
});

test("a channel ID typed before a provider change survives the repaint", async () => {
  const { $, set, fire } = await mounted();
  await until(() => $("#slack-channel-id") !== null);
  set("#slack-channel-id", "C0TYPED");
  set("#slack-agent-provider", "openai");
  fire($("#slack-agent-provider"), "change");
  expect($<HTMLInputElement>("#slack-channel-id").value).toBe("C0TYPED");
});

test("a failed live check shows the saved install apart from Slack's answer", async () => {
  Object.assign(slack, { channel: "C0CHECKOUT", revision: 1, down: ["PUT"] });
  const { $, click } = await mounted();
  await until(() => $("#slack-channel-bot") !== null);
  await click("channel-check");
  expect($("#slack-channel-install").textContent).toContain("saved installation");
  expect($("#slack-channel-live").dataset.live).toBe("failed");
  expect($('a[href$="/workspace/integrations"]').textContent).toBe("Open Integrations");
});

test("a conflict whose refresh fails offers no confirmation until a read succeeds", async () => {
  const { $, set, submit, click } = await mounted();
  await until(() => $("#slack-channel-id") !== null);
  Object.assign(slack, { installed: false, down: ["GET"] });
  set("#slack-channel-id", "C0SUPPORT");
  await submit("#slack-agent-channel-form");
  expect($("#slack-channel-id")).toBeNull();
  expect($("#slack-channel-install").textContent).toBe("Connect Slack first.");
  slack.down = [];
  await click("channel-reload");
  expect($("#slack-channel-install").textContent).toBe("Slack isn't connected to this workspace.");
  expect($<HTMLInputElement>("#slack-channel-id").disabled).toBe(true);
});

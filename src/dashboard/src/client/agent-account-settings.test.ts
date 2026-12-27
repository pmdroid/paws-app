import { agentAccountShortcut } from "./agent-account-shortcuts";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import type { InstalledAgent } from "../agents";
import { bundledAgents, sampleAgent } from "../../../../test/installed-agents-fixture";
import {
  createAgentAccountSettings,
  renderAgentAccountSettings as renderView,
  type AccountsView,
  type CentralAccount,
} from "./agent-account-settings";
import { renderSettingsPage, setSettingsAdmin } from "./settings-pages";
import { settleReactWork } from "./settle-react";
import { unmountReactRoots } from "./react-roots";

const ENGINE = "http://127.0.0.1:8787";
const account = (id: string, label: string): CentralAccount => ({
  ...{ id, label, agent: "claude", extraUsage: false, signingIn: false },
  credential: { refreshedAt: 0, runner: "R1" },
  usage: { limits: [{ window: "5h", usedPercent: 40, resetsAt: null }], observedAt: 0 },
});
const renderAgentAccountSettings = (view: Omit<AccountsView, "agents"> & Partial<AccountsView>) =>
  renderView({ agents: [...bundledAgents], ...view });
const GLOBALS = ["window", "document", "Element", "HTMLElement", "Event"] as const;
const saved = new Map<string, unknown>();
const realFetch = globalThis.fetch;
let window: Window;
let requests: { method: string; path: string; body: unknown }[];
let canManage: boolean;
let failure: string | null;
let status: number;
let runners: { id: string; name: string; ownerUserId: string }[] | null;
let agent: CentralAccount["agent"];
let deviceState: string;
let polls: number;
let keyed: boolean;
let accountLabel: string;
let admin: boolean;
let agents: readonly InstalledAgent[] | null;
let google: { accepted: boolean; signedIn: boolean };

beforeEach(() => {
  window = new Window({ url: `${ENGINE}/settings/agent-accounts` });
  for (const name of GLOBALS) {
    saved.set(name, (globalThis as Record<string, unknown>)[name]);
    (globalThis as Record<string, unknown>)[name] =
      name === "window" ? window : (window as unknown as Record<string, unknown>)[name];
  }
  window.document.head.innerHTML = '<meta name="paws-csrf" content="token-1">';
  requests = [];
  canManage = true;
  failure = null;
  status = 409;
  runners = [
    { id: "R1", name: "agentbox", ownerUserId: "U1" },
    { id: "R2", name: "otherbox", ownerUserId: "U2" },
  ];
  agent = "claude";
  deviceState = "pending";
  polls = 0;
  keyed = false;
  accountLabel = "Work";
  admin = true;
  agents = bundledAgents;
  google = { accepted: false, signedIn: false };
  window.HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  globalThis.fetch = (async (url: URL | string, init: RequestInit) => {
    const { pathname, search } = new URL(String(url), ENGINE);
    const method = init.method ?? "GET";
    if (method !== "GET") {
      requests.push({
        method,
        path: pathname + search,
        body: init.body ? JSON.parse(String(init.body)) : undefined,
      });
      expect(new Headers(init.headers).get("x-paws-csrf")).toBe("token-1");
    }
    if (failure && method !== "GET") return Response.json({ error: failure }, { status });
    if (pathname === "/api/auth/session") return Response.json({ userId: "U1", role: "admin" });
    if (pathname === "/api/agents")
      return Response.json({ admin, agents }, { status: agents ? 200 : 500 });
    if (pathname === "/api/runners")
      return runners
        ? Response.json({ runners })
        : Response.json({ error: "down" }, { status: 500 });
    if (pathname.endsWith("/device")) {
      if (method === "GET") {
        polls++;
        return Response.json({ state: deviceState });
      }
      return Response.json({
        userCode: "ABCD-1234",
        verificationUri: "https://auth.openai.com/codex/device",
        interval: 0.03,
        expiresAt: Date.now() + 300000,
      });
    }
    if (method === "PATCH") accountLabel = JSON.parse(String(init.body)).label;
    if (pathname.endsWith("/api-key")) keyed = true;
    if (pathname.endsWith("/google-terms")) google.accepted = true;
    if (pathname.endsWith("/google-sign-in") && method === "POST")
      return Response.json({ url: "https://accounts.google.com/o/oauth2/v2/auth?state=s" });
    if (pathname.endsWith("/google-sign-in")) google.signedIn = true;
    if (method === "POST" && pathname === "/api/runners/agent-accounts")
      return Response.json({ id: "A1" }, { status: 201 });
    if (method !== "GET") return Response.json({ ok: true });
    const first = {
      ...account("A1", accountLabel),
      agent,
      ...(google.accepted ? { googleTermsAccepted: true } : {}),
      ...(google.signedIn
        ? { signInMethod: "google-ai-plan", email: "plan@test.invalid" }
        : agent === "opencode"
          ? { credential: null, usage: null }
          : {}),
    };
    return Response.json({
      canManage,
      admin,
      googleNotice: { text: "Google logs prompts.", url: "https://ai.google.dev/terms" },
      accounts: [
        keyed
          ? {
              ...first,
              auth: "api_key",
              usage: { limits: [], observedAt: 0, unavailable: "Billed per use" },
            }
          : first,
        account("A2", "Home"),
      ],
    });
  }) as typeof fetch;
});

afterEach(async () => {
  await unmountReactRoots();
  globalThis.fetch = realFetch;
  for (const [name, value] of saved) (globalThis as Record<string, unknown>)[name] = value;
  saved.clear();
  await window.happyDOM.close();
});

const settle = async () => {
  for (let turn = 0; turn < 5; turn++) await new Promise((resolve) => setTimeout(resolve, 0));
  await settleReactWork();
};
async function mount(page = createAgentAccountSettings()) {
  window.document.body.innerHTML = renderSettingsPage("agent-accounts");
  const root = window.document.querySelector("#agent-account-settings") as unknown as HTMLElement;
  page.mount(root, ENGINE);
  await settle();
  return root;
}
const click = async (root: HTMLElement, id: string, action: string) => {
  const control = () =>
    root.querySelector<HTMLElement>(`[data-account-id="${id}"] [data-account-action="${action}"]`);
  if (!control()) {
    root
      .querySelector<HTMLElement>(`[data-account-id="${id}"] [data-account-action="open"]`)!
      .click();
    await settle();
  }
  control()!.click();
  await settle();
};

test("an admin adds, reorders, toggles extra usage, signs out and signs in", async () => {
  setSettingsAdmin(true);
  const root = await mount();
  expect(root.querySelector("h2")?.textContent).toBe("Claude");
  expect([...root.querySelectorAll("li strong")].map((node) => node.textContent)).toEqual([
    "Work",
    "Home",
  ]);
  expect(root.querySelector("[data-account-status]")).toBeNull();
  await click(root, "A1", "open");
  const form = root.querySelector("[data-account-add]")!;
  (form.querySelector("select") as unknown as HTMLSelectElement).value = "codex";
  (form.querySelector("input") as unknown as HTMLInputElement).value = " Team ";
  (form.querySelector("button") as unknown as HTMLButtonElement).click();
  await settle();
  await click(root, "A2", "up");
  await click(root, "A1", "extra-usage");
  await click(root, "A1", "sign-out");
  expect(root.querySelector('[role="alert"]')?.textContent).toContain(
    "Sign Work out on every runner?",
  );
  await click(root, "A1", "sign-out-confirm");
  expect(requests).toEqual([
    {
      method: "POST",
      path: "/api/runners/agent-accounts",
      body: { agent: "codex", label: "Team" },
    },
    {
      method: "PUT",
      path: "/api/runners/agent-accounts/order",
      body: { agent: "claude", ids: ["A2", "A1"] },
    },
    {
      method: "PUT",
      path: "/api/runners/agent-accounts/A1/extra-usage",
      body: { extraUsage: true },
    },
    { method: "DELETE", path: "/api/runners/agent-accounts/A1/credential", body: undefined },
  ]);
});

test("accounts show their priority, and an admin disables, enables and removes one", async () => {
  setSettingsAdmin(true);
  const root = await mount();
  expect([...root.querySelectorAll("[data-account-rank]")].map((node) => node.textContent)).toEqual(
    ["1", "2"],
  );
  expect([...root.querySelectorAll("[data-account-role]")].map((node) => node.textContent)).toEqual(
    ["Used first", "Duplicate: remove it"],
  );
  const duplicate = root.querySelector('[data-account-id="A2"]')!;
  expect(duplicate.querySelector('[data-account-action="remove"]')?.textContent).toBe("Remove");
  await click(root, "A2", "disable");
  await click(root, "A2", "remove");
  expect(root.querySelector('[role="alert"]')?.textContent).toContain("Remove Home?");
  await click(root, "A2", "keep");
  expect(root.querySelector('[role="alert"]')).toBeNull();
  await click(root, "A2", "remove");
  await click(root, "A2", "remove-confirm");
  expect(requests).toEqual([
    { method: "PUT", path: "/api/runners/agent-accounts/A2/enabled", body: { enabled: false } },
    { method: "DELETE", path: "/api/runners/agent-accounts/A2", body: undefined },
  ]);
});

test("the add form omits an agent with an account and disappears when all agents have one", () => {
  const view = {
    canManage: true,
    accounts: [account("A1", "Work")],
    runners: {},
    busy: null,
    error: null,
    confirm: null,
  };
  const html = renderAgentAccountSettings(view);
  expect(html).toContain('aria-current="page">Agent accounts</a>');
  expect(html).not.toContain('<option value="claude">');
  expect(html).toContain('<option value="codex">');
  expect(html).not.toContain('<option value="grok">');
  const accounts = (["claude", "codex", "grok", "opencode"] as const).map((kind) => ({
    ...account(kind, kind),
    agent: kind,
  }));
  expect(renderAgentAccountSettings({ ...view, accounts })).not.toContain("data-account-add");
});

test("accounts hide runner sign-in reports", async () => {
  const root = await mount();
  expect(root.querySelector("[data-account-id]")).not.toBeNull();
  expect(root.querySelector('[data-account-id] [aria-label="Runners"]')).toBeNull();
  expect(root.textContent).not.toContain("Sign-in not reported");
});

test("credential refresh status appears in the manager panel and the read-only row", async () => {
  const root = await mount();
  expect(root.querySelector("[data-account-status]")).toBeNull();
  await click(root, "A1", "open");
  expect(root.querySelector(".acct-panel [data-account-status]")?.textContent).toMatch(
    /^Refreshed .+ by agentbox$/,
  );
  canManage = false;
  const readOnly = await mount();
  expect(readOnly.querySelector(".acct-title [data-account-status]")?.textContent).toMatch(
    /^Refreshed .+ by agentbox$/,
  );
});

test("a disabled account says runs skip it and offers Enable", () => {
  const html = renderAgentAccountSettings({
    canManage: true,
    accounts: [{ ...account("A1", "Work"), enabled: false }],
    runners: {},
    busy: null,
    error: null,
    confirm: null,
    open: "A1",
  });
  expect(html).toContain("Runs skip this account");
  expect(html).toContain('data-account-action="enable"');
  expect(html).not.toContain("data-account-rank");
});

test("a Claude account takes a pasted setup token and clears the field", async () => {
  setSettingsAdmin(true);
  const root = await mount();
  await click(root, "A1", "open");
  const card = root.querySelector('[data-account-id="A1"]')!;
  const form = card.querySelector("[data-account-token]")!;
  const input = form.querySelector("input") as unknown as HTMLInputElement;
  expect(input.type).toBe("password");
  input.value = " sk-ant-oat01-abc ";
  (form.querySelector("button") as unknown as HTMLButtonElement).click();
  await settle();
  expect(requests).toEqual([
    {
      method: "PUT",
      path: "/api/runners/agent-accounts/A1/token",
      body: { token: "sk-ant-oat01-abc" },
    },
  ]);
  expect(
    (
      root.querySelector(
        '[data-account-id="A1"] [data-account-token] input',
      ) as unknown as HTMLInputElement
    ).value,
  ).toBe("");
});

test("only Claude accounts render a setup token field, on the opened row", () => {
  const html = (open: string | null) =>
    renderAgentAccountSettings({
      canManage: true,
      accounts: [account("A1", "Work"), { ...account("A2", "Codex"), agent: "codex" }],
      runners: { R1: "agentbox" },
      busy: null,
      error: null,
      confirm: null,
      open,
    });
  expect(html(null)).not.toMatch(/data-account-token|data-account-action="sign-in"/);
  expect(html("A1").match(/data-account-token/g)).toHaveLength(1);
  expect(html("A1")).not.toContain('data-account-action="sign-in"');
  expect(html("A2")).not.toContain("data-account-token");
  expect(html("A2")).toMatch(/data-account-id="A2"[^]*data-account-action="sign-in"/);
});

test("signed-out rows show their next action with no runners and their editors closed", () => {
  const out = (id: string, kind: CentralAccount["agent"]) => ({
    ...account(id, id),
    agent: kind,
    credential: null,
    usage: null,
  });
  window.document.body.innerHTML = renderAgentAccountSettings({
    canManage: true,
    accounts: [out("A1", "claude"), out("A2", "codex"), out("A3", "grok")],
    runners: {},
    busy: null,
    error: null,
    confirm: null,
  });
  const row = (id: string) => window.document.querySelector(`[data-account-id="${id}"]`)!;
  expect(window.document.querySelectorAll(".acct-panel")).toHaveLength(0);
  expect(row("A1").querySelector('[data-account-action="open"].primary')?.textContent).toBe(
    "Add setup token",
  );
  expect(row("A2").querySelector('button[data-account-action="sign-in"]')?.textContent).toBe(
    "Sign in",
  );
  expect(row("A3").textContent).toContain("Agent not installed");
  expect(row("A3").querySelectorAll("button")).toHaveLength(1);
  expect(row("A3").querySelector("button")?.textContent).toBe("Remove");
  expect(window.document.querySelector("[data-account-runnerless]")).toBeNull();
});

test("Add account sits closed above the lists and opens when there are none", () => {
  const render = (accounts: CentralAccount[]) => {
    window.document.body.innerHTML = renderAgentAccountSettings({
      canManage: true,
      accounts,
      runners: {},
      busy: null,
      error: null,
      confirm: null,
    });
    return window.document.querySelector("#agent-account-add") as unknown as HTMLDetailsElement;
  };
  const add = render([account("A1", "Work")]);
  expect(add.open).toBe(false);
  expect(add.querySelector("summary")?.textContent).toBe("Add account");
  expect(add.closest(".acct-page")?.firstElementChild?.contains(add)).toBe(true);
  expect(render([]).open).toBe(true);
});

test("an admin sees the API's error message", async () => {
  setSettingsAdmin(true);
  const root = await mount();
  failure = "Agent account is unavailable";
  await click(root, "A1", "disable");
  expect(root.querySelector('[role="alert"]')?.textContent).toBe(failure);
});

test("when runners cannot be loaded, the page says so and keeps sign-in", async () => {
  agent = "codex";
  runners = null;
  const root = await mount();
  expect(root.querySelector('[role="alert"]')?.textContent).toBe(
    "Your runners could not be loaded. Reload to try again.",
  );
  expect(root.querySelector("[data-account-runnerless]")).toBeNull();
  await click(root, "A1", "open");
  expect(root.querySelector('[data-account-action="sign-in"]')).not.toBeNull();
});

test("a signed-in Codex account offers Sign in again without an owned runner", async () => {
  agent = "codex";
  runners = [{ id: "R2", name: "otherbox", ownerUserId: "U2" }];
  const root = await mount();
  await click(root, "A1", "open");
  expect(root.querySelector('button[data-account-action="sign-in"]')?.textContent).toBe(
    "Sign in again",
  );
  expect(root.querySelector("[data-account-runnerless]")).toBeNull();
  await click(root, "A2", "open");
  expect(root.querySelectorAll("[data-account-runnerless]")).toHaveLength(0);
  expect(root.querySelectorAll('[data-account-id="A2"] [data-account-token]')).toHaveLength(1);
  expect(root.querySelector("[data-account-add]")).not.toBeNull();
});

for (const code of [
  "Runner belongs to another member",
  "Agent account belongs to another member",
]) {
  test(`a 403 "${code}" shows inline on the account row`, async () => {
    const root = await mount();
    failure = code;
    status = 403;
    await click(root, "A1", "disable");
    expect(root.querySelector('[data-account-id="A1"] [data-account-error]')?.textContent).toBe(
      code,
    );
    expect(root.querySelector('[data-account-id="A2"] [data-account-error]')).toBeNull();
    expect(root.querySelector(".acct-page > [role='alert']")).toBeNull();
    failure = null;
    await click(root, "A1", "extra-usage");
    expect(root.querySelector("[data-account-error]")).toBeNull();
  });
}

test("any other 403 stays a page-level error", async () => {
  const root = await mount();
  failure = "Only workspace admins can do this.";
  status = 403;
  await click(root, "A1", "disable");
  expect(root.querySelector("[data-account-error]")).toBeNull();
  expect(root.querySelector(".acct-page > [role='alert']")?.textContent).toBe(failure);
});

test("a member sees the accounts read-only, with no controls", async () => {
  setSettingsAdmin(false);
  canManage = false;
  const root = await mount();
  expect([...root.querySelectorAll("li strong")].map((node) => node.textContent)).toEqual([
    "Work",
    "Home",
  ]);
  expect(root.querySelectorAll("button, input, select, form, [draggable]")).toHaveLength(0);
  expect(requests).toEqual([]);
});

test("Codex sign-in shows a device code, polls and closes after approval", async () => {
  agent = "codex";
  const root = await mount();
  await click(root, "A1", "sign-in");
  const dialog = window.document.querySelector("dialog")!;
  expect(dialog.querySelector("h2")?.textContent).toBe("Sign in to Codex for Work");
  expect(dialog.querySelector("[data-device-code]")?.textContent).toBe("ABCD-1234");
  expect(dialog.querySelector("a")?.href).toBe("https://auth.openai.com/codex/device");
  expect(dialog.textContent).toContain("Waiting for you to approve… expires in 5 min");
  expect(dialog.textContent).not.toContain("agentbox");
  expect(dialog.querySelector("pre")).toBeNull();
  await new Promise((resolve) => setTimeout(resolve, 45));
  expect(polls).toBeGreaterThan(0);
  deviceState = "signed-in";
  await new Promise((resolve) => setTimeout(resolve, 45));
  expect(dialog.textContent).toContain("Signed in");
  await new Promise((resolve) => setTimeout(resolve, 1050));
  expect(window.document.querySelector("dialog")).toBeNull();
  expect(requests.some((entry) => entry.path.endsWith("/sign-in"))).toBe(false);
});
for (const state of ["expired", "denied"]) {
  test(`device sign-in ${state} offers Retry`, async () => {
    agent = "codex";
    deviceState = state;
    const root = await mount();
    await click(root, "A1", "sign-in");
    await new Promise((resolve) => setTimeout(resolve, 45));
    const dialog = window.document.querySelector("dialog")!;
    expect(dialog.textContent).toContain(`Sign-in ${state}`);
    const retry = dialog.querySelector("[data-device-retry]") as unknown as HTMLButtonElement;
    expect(retry.hidden).toBe(false);
    deviceState = "pending";
    retry.click();
    await settle();
    expect((dialog.querySelector("[data-device-challenge]") as unknown as HTMLElement).hidden).toBe(
      false,
    );
    expect(requests.filter((entry) => entry.path.endsWith("/device"))).toHaveLength(2);
    (dialog.querySelector("[data-device-close]") as unknown as HTMLButtonElement).click();
  });
}

for (const [provider, name, link] of [["opencode", "OpenCode", "Open OpenCode sign-in"]] as const) {
  test(`${name} sign-in shows the device dialog with no terminal, even with no runner`, async () => {
    agent = provider;
    runners = [];
    const root = await mount();
    await click(root, "A1", "sign-in");
    expect(requests).toEqual([
      { method: "POST", path: "/api/runners/agent-accounts/A1/device", body: undefined },
    ]);
    const dialog = window.document.querySelector("dialog")!;
    expect(dialog.querySelector("h2")?.textContent).toBe(`Sign in to ${name} for Work`);
    expect(dialog.querySelector("[data-device-code]")?.textContent).toBe("ABCD-1234");
    expect(dialog.querySelector("a")?.textContent).toBe(link);
    expect(dialog.querySelector("a")?.href).toBe("https://auth.openai.com/codex/device");
    expect(dialog.textContent).toContain("Waiting for you to approve");
    expect(dialog.textContent).not.toContain("Reply to");
    expect(window.document.querySelector("pre, [data-agent-terminal]")).toBeNull();
    (dialog.querySelector("[data-device-close]") as unknown as HTMLButtonElement).click();
  });
}

for (const manage of [true, false]) {
  test(`usage windows and account states render with management ${manage}`, () => {
    const reset = Date.now() + 3600000;
    const row = account("A1", "Work");
    row.usage = {
      observedAt: Date.now() - 180000,
      limits: [
        { window: "5-hour", usedPercent: 62, resetsAt: reset },
        { window: "Weekly", usedPercent: 30, resetsAt: reset + 86400000 },
      ],
    };
    const render = () => {
      window.document.body.innerHTML = renderAgentAccountSettings({
        canManage: manage,
        accounts: [row],
        runners: {},
        busy: null,
        error: null,
        confirm: null,
      });
      return window.document.body.textContent;
    };
    expect(render()).toContain("5h62%Resets");
    expect(render()).toContain("7d30%Resets");
    expect(render()).toContain(
      new Date(reset + 86400000).toLocaleString([], {
        weekday: "short",
        hour: "numeric",
        minute: "2-digit",
      }),
    );
    expect(render()).toContain("Updated 3 min ago");
    expect(window.document.querySelectorAll("progress")).toHaveLength(2);
    expect(window.document.querySelector("progress")?.value).toBe(62);
    row.usage.stale = true;
    row.usage.limits[0]!.usedPercent = 100;
    expect(render()).toContain("Usage may be out of date");
    expect(render()).toContain("Limit reached");
    expect(window.document.querySelector("progress")?.className).toBe("meter account-meter");
    row.extraUsage = true;
    expect(render()).toContain("On extra usage");
    row.usage.unavailable = "Usage unavailable (HTTP 429)";
    expect(render()).toContain("Usage unavailable (HTTP 429)");
    row.usage.limits = [];
    row.usage.unavailable = "Usage not available for this sign-in";
    expect(render()).toContain("Usage not available for this sign-in");
    expect(render()).not.toContain("Usage may be out of date");
    row.usage = null;
    render();
    expect(window.document.querySelector("[data-account-usage]")).toBeNull();
  });
}

test("usage lines show compact window labels, percentages and reset times", () => {
  const observedAt = Date.now() - 120000;
  const resetsAt = Date.now() + 3 * 86400000;
  const until = new Date(resetsAt).toLocaleString([], {
    weekday: "short",
    hour: "numeric",
    minute: "2-digit",
  });
  const healthy = account("A1", "Work");
  healthy.usage = { observedAt, limits: [{ window: "5-hour", usedPercent: 40, resetsAt: null }] };
  const spent = { ...account("A2", "Spare"), agent: "codex" as const };
  spent.usage = { observedAt, limits: [{ window: "Weekly", usedPercent: 100, resetsAt }] };
  window.document.body.innerHTML = renderAgentAccountSettings({
    canManage: true,
    accounts: [healthy, spent],
    runners: {},
    busy: null,
    error: null,
    confirm: null,
  });
  const text = (id: string) =>
    window.document.querySelector(`[data-account-id="${id}"] .meter-row`)?.textContent;
  expect(text("A1")).toBe("5h40%");
  expect(text("A2")).toBe(`7d100%Resets ${until}`);
});

const submitKey = async (root: HTMLElement, key: string) => {
  const form = root.querySelector('[data-account-id="A1"] [data-account-api-key]')!;
  (form.querySelector("input") as unknown as HTMLInputElement).value = key;
  (form.querySelector("button") as unknown as HTMLButtonElement).click();
  await settle();
};

test("adding an API key signs the account in, billed per use, and never shows the key", async () => {
  const root = await mount();
  await click(root, "A1", "api-key");
  const input = root.querySelector(
    '[data-account-id="A1"] [data-account-api-key] input',
  ) as unknown as HTMLInputElement;
  expect(input.type).toBe("password");
  expect(input.placeholder).toBe("Anthropic API key");
  await submitKey(root, " sk-proj-secret-123 ");
  expect(requests).toEqual([
    {
      method: "PUT",
      path: "/api/runners/agent-accounts/A1/api-key",
      body: { key: "sk-proj-secret-123" },
    },
  ]);
  const card = root.querySelector('[data-account-id="A1"]')!;
  expect(card.querySelector("[data-account-usage]")?.textContent).toBe("API key · billed per use");
  expect(card.querySelector(".ds-status")?.textContent).toBe("Signed in");
  expect(card.querySelector("progress")).toBeNull();
  expect(card.querySelector("[data-account-api-key]")).toBeNull();
  expect(card.querySelector("[data-account-rank]")?.textContent).toBe("1");
  for (const action of ["sign-out", "disable", "remove", "api-key"])
    expect(card.querySelector(`[data-account-action="${action}"]`)).not.toBeNull();
  expect(root.innerHTML).not.toContain("sk-proj-secret-123");
  for (const field of root.querySelectorAll("input"))
    expect((field as unknown as HTMLInputElement).value).not.toContain("secret");
});

test("a rejected API key shows the server's message and keeps the field", async () => {
  agent = "codex";
  const root = await mount();
  await click(root, "A1", "api-key");
  failure = "This key was not accepted by OpenAI.";
  status = 400;
  await submitKey(root, "xai-bad");
  const card = root.querySelector('[data-account-id="A1"]')!;
  expect(card.querySelector("[data-account-error]")?.textContent).toBe(failure);
  expect(card.querySelector("[data-account-api-key] input")).not.toBeNull();
  expect(root.querySelectorAll(".acct-panel")).toHaveLength(1);
  expect(root.innerHTML).not.toContain("xai-bad");
  await click(root, "A1", "api-key-cancel");
  expect(root.querySelector("[data-account-api-key]")).toBeNull();
});

test("the API key placeholder names each agent's provider", () => {
  for (const [kind, provider] of [
    ["claude", "Anthropic"],
    ["codex", "OpenAI"],
    ["opencode", "OpenRouter"],
  ] as const)
    expect(
      renderAgentAccountSettings({
        canManage: true,
        accounts: [{ ...account("A1", "Work"), agent: kind }],
        runners: {},
        busy: null,
        error: null,
        confirm: null,
        apiKey: "A1",
      }),
    ).toContain(`placeholder="${provider} API key"`);
});

test("adding an account with API key opens its key field; Subscription is the default", async () => {
  const root = await mount();
  root.querySelector<HTMLDetailsElement>("#agent-account-add")!.open = true;
  const form = root.querySelector("[data-account-add]")!;
  const auth = form.querySelector('select[name="auth"]') as unknown as HTMLSelectElement;
  expect(auth.value).toBe("subscription");
  auth.value = "api_key";
  (form.querySelector("input") as unknown as HTMLInputElement).value = "Keys";
  (form.querySelector("button") as unknown as HTMLButtonElement).click();
  await settle();
  expect(requests).toEqual([
    {
      method: "POST",
      path: "/api/runners/agent-accounts",
      body: { agent: "codex", label: "Keys" },
    },
  ]);
  expect(root.querySelector('[data-account-id="A1"] [data-account-api-key]')).not.toBeNull();
  expect(root.querySelector('[data-account-id="A2"] [data-account-api-key]')).toBeNull();
  expect(root.querySelector<HTMLDetailsElement>("#agent-account-add")!.open).toBe(false);
});

test("opening another row closes the previous row's key field and confirmation", async () => {
  const root = await mount();
  await click(root, "A1", "api-key");
  await click(root, "A2", "open");
  expect(root.querySelectorAll(".acct-panel")).toHaveLength(1);
  expect(root.querySelector("[data-account-api-key]")).toBeNull();
  expect(
    root
      .querySelector('[data-account-id="A1"] [data-account-action="open"]')
      ?.getAttribute("aria-expanded"),
  ).toBe("false");
  await click(root, "A2", "remove");
  await click(root, "A1", "open");
  expect(root.querySelector('[role="alert"]')).toBeNull();
  expect(root.querySelector('[data-account-id="A1"] .acct-panel')).not.toBeNull();
});

test("an open key field replaces the signed-out row's sign-in action", () => {
  const html = (row: CentralAccount, view: { open?: string; apiKey?: string }) =>
    renderAgentAccountSettings({
      canManage: true,
      accounts: [row],
      runners: {},
      busy: null,
      error: null,
      confirm: null,
      ...view,
    });
  const out = { ...account("A1", "Work"), agent: "codex" as const, credential: null, usage: null };
  expect(html(out, {})).toContain('data-account-action="sign-in"');
  expect(html(out, { apiKey: "A1" })).not.toContain('data-account-action="sign-in"');
});

test("j and k move between agent groups, Enter manages the focused account and n opens Add account", async () => {
  agent = "codex";
  const root = await mount();
  const press = (key: string) => agentAccountShortcut(key);
  press("j");
  expect(window.document.activeElement?.id).toBe("account-row-A2");
  press("j");
  expect(window.document.activeElement?.id).toBe("account-row-A1");
  press("k");
  expect(window.document.activeElement?.id).toBe("account-row-A2");
  press("Enter");
  await settle();
  expect(root.querySelector("[data-account-id='A2'] .acct-panel")).not.toBeNull();
  press("n");
  expect(root.querySelector("#agent-account-add")?.hasAttribute("open")).toBe(true);
  expect(window.document.activeElement?.getAttribute("name")).toBe("agent");
});

test("Manage saves an edited account name", async () => {
  const root = await mount();
  await click(root, "A1", "open");
  const input = root.querySelector<HTMLInputElement>("#account-name-A1")!;
  input.value = " Studio ";
  root.querySelector<HTMLButtonElement>("[data-account-rename] button")!.click();
  await settle();
  expect(requests).toEqual([
    { method: "PATCH", path: "/api/runners/agent-accounts/A1", body: { label: "Studio" } },
  ]);
  expect(root.querySelector("[data-account-id='A1'] strong")?.textContent).toBe("Studio");
});

test("a rejected rename keeps the draft editable and shows the error on its account", async () => {
  const root = await mount();
  await click(root, "A1", "open");
  const accountRow = () => root.querySelector("[data-account-id='A1']")!;
  const name = () => accountRow().querySelector<HTMLInputElement>("#account-name-A1")!;
  const save = () =>
    accountRow().querySelector<HTMLButtonElement>("[data-account-rename] button")!.click();
  expect(name().closest("[draggable=true]")).toBeNull();
  expect(accountRow().querySelector(".acct-row[draggable=true]")).not.toBeNull();

  failure = "Another account for this agent has that label";
  name().value = " Home ";
  save();
  await settle();
  expect(name().value).toBe(" Home ");
  expect(name().readOnly).toBe(false);
  expect(accountRow().querySelector("[data-account-error]")?.textContent).toBe(failure);
  expect(root.querySelector(".acct-page > [role='alert']")).toBeNull();

  failure = null;
  name().value = "Studio";
  save();
  await settle();
  expect(accountRow().querySelector(".acct-title strong")?.textContent).toBe("Studio");
  expect(accountRow().querySelector("[data-account-error]")).toBeNull();
});

test("an admin accepts Google's notice, opens the sign-in link and sends the pasted address", async () => {
  agent = "opencode";
  const root = await mount();
  await click(root, "A1", "google");
  const card = () => root.querySelector('[data-account-id="A1"]')!;
  expect(card().querySelector("[data-google-notice]")?.textContent).toContain(
    "Google logs prompts.",
  );
  expect(card().querySelector("[data-google-admin]")).toBeNull();
  await click(root, "A1", "google-accept");
  const link = card().querySelector("[data-google-link]") as unknown as HTMLAnchorElement;
  expect(link.href).toBe("https://accounts.google.com/o/oauth2/v2/auth?state=s");
  expect(link.target).toBe("_blank");
  const form = card().querySelector("[data-google-address]")!;
  expect(form.textContent).toContain("it starts with http://127.0.0.1:8085");
  failure = "The address does not match this sign-in.";
  status = 400;
  (form.querySelector("input") as unknown as HTMLInputElement).value = " http://127.0.0.1:8085/x ";
  (form.querySelector("button") as unknown as HTMLButtonElement).click();
  await settle();
  expect(card().querySelector("[data-account-error]")?.textContent).toBe(failure);
  expect(card().querySelector("[data-google-address]")).not.toBeNull();
  failure = null;
  (card().querySelector("[data-google-address] button") as unknown as HTMLButtonElement).click();
  await settle();
  expect(requests.map(({ method, path }) => `${method} ${path}`)).toEqual([
    "POST /api/runners/agent-accounts/A1/google-terms",
    "POST /api/runners/agent-accounts/A1/google-sign-in",
    "PUT /api/runners/agent-accounts/A1/google-sign-in",
    "PUT /api/runners/agent-accounts/A1/google-sign-in",
  ]);
  expect(requests.at(-1)!.body).toEqual({ address: "http://127.0.0.1:8085/x" });
  expect(card().querySelector("[data-google-sign-in]")).toBeNull();
  expect(card().querySelector("[data-account-usage]")?.textContent).toBe(
    "plan@test.invalid · Google AI plan",
  );
});

test("a member sees Google's notice without an accept button", async () => {
  agent = "opencode";
  admin = false;
  const root = await mount();
  await click(root, "A1", "google");
  const card = root.querySelector('[data-account-id="A1"]')!;
  expect(card.querySelector("[data-google-notice]")).not.toBeNull();
  expect(card.querySelector("[data-google-admin]")?.textContent).toBe(
    "An admin must accept Google's terms first.",
  );
  expect(card.querySelector('[data-account-action="google-accept"]')).toBeNull();
  expect(requests).toEqual([]);
});

test("a Google AI plan account shows its allowance instead of usage bars", () => {
  const resetsAt = Date.UTC(2030, 0, 1, 9);
  const plan = (id: string, allowance: CentralAccount["allowance"]): CentralAccount => ({
    ...account(id, id),
    agent: "opencode",
    signInMethod: "google-ai-plan",
    email: `${id}@test.invalid`,
    allowance,
  });
  window.document.body.innerHTML = renderAgentAccountSettings({
    canManage: true,
    accounts: [
      plan("A1", { reached: false, resetsAt: null, recheckAt: null }),
      plan("A2", { reached: true, resetsAt, recheckAt: resetsAt }),
    ],
    runners: {},
    busy: null,
    error: null,
    confirm: null,
  });
  const card = (id: string) => window.document.querySelector(`[data-account-id="${id}"]`)!;
  expect(card("A1").querySelector("[data-account-allowance]")?.textContent).toBe(
    "Allowance available",
  );
  expect(card("A2").querySelector("[data-account-allowance]")?.textContent).toStartWith(
    "Monthly allowance reached, resets ",
  );
  expect(card("A2").querySelector(".ds-status")?.textContent).toBe("Limit reached");
  expect(window.document.querySelector("progress")).toBeNull();
  expect(card("A1").querySelector(".acct-title")?.textContent).not.toContain("Updated");
});

test("a longer status widens the status column on every row", () => {
  const page = (row: CentralAccount) => {
    window.document.body.innerHTML = renderAgentAccountSettings({
      canManage: true,
      accounts: [account("A1", "Work"), row],
      runners: {},
      busy: null,
      error: null,
      confirm: null,
    });
    return window.document.querySelector(".acct-page")!.classList.contains("acct-status-wide");
  };
  const codex = { ...account("A2", "Team"), agent: "codex" as const };
  expect(page(codex)).toBe(false);
  expect(page({ ...codex, health: "expiring" })).toBe(true);
});

const page = { canManage: true, runners: null, busy: null, error: null, confirm: null };

test("an added agent offers its own sign-ins, and one that was removed only offers Remove", () => {
  const [plan, apiKey] = sampleAgent.signIns;
  const key = { ...apiKey!, vendor: "Sample <vendor>" };
  const sample = { ...sampleAgent, label: "Sample <harness>", signIns: [key] };
  const view = {
    ...page,
    accounts: [{ ...account("p", "Saved account"), agent: "sample-agent", credential: null }],
    agents: [sample],
  };
  const shown = renderView(view);
  expect(shown).toContain("Sample &lt;harness&gt;");
  expect(shown).toContain("Add API key");
  expect(shown).not.toContain('value="sample-agent"');
  const open = renderView({ ...view, open: "p", apiKey: "p" });
  expect(open).toContain("Sample &lt;vendor&gt; API key");
  expect(open).not.toContain("Extra usage");
  expect(open).not.toContain('data-account-action="sign-in"');
  const device = renderView({
    ...view,
    open: "p",
    agents: [{ ...sample, signIns: bundledAgents[1]!.signIns }],
  });
  expect(device).toContain('data-account-action="sign-in"');
  expect(device).toContain('data-account-action="api-key"');
  const pasted = { ...plan!, help: "Run <sample>." };
  const token = renderView({ ...view, open: "p", agents: [{ ...sample, signIns: [pasted] }] });
  expect(token).toContain("data-account-token");
  expect(token).toContain("Run &lt;sample&gt;.");
  expect(token).not.toContain('data-account-action="api-key"');
  const empty = { ...view, accounts: [] };
  expect(renderView(empty)).toContain('value="sample-agent"');
  expect(renderView(empty)).toMatch(/<select name="auth" disabled>.*value="api_key" selected/);
  const none = renderView({ ...empty, agents: [{ ...sample, signIns: [] }] });
  expect(none).not.toContain('value="sample-agent"');
  expect(none).toContain("doesn't use member accounts");
  const gone = renderView({ ...view, agents: [...bundledAgents] });
  expect(gone).toContain("saved accounts cannot run");
  expect(gone).toContain("Agent not installed");
  expect(gone).toContain('data-account-action="remove"');
  expect(gone).not.toContain("Add API key");
});

test("only installed agents are offered, and a removed one keeps its name and its account", () => {
  const html = renderView({ ...page, accounts: [account("A1", "Work")], agents: [sampleAgent] });
  expect(html.match(/<option value="(?!subscription|api_key)[^"]+">/g)).toEqual([
    '<option value="sample-agent">',
  ]);
  window.document.body.innerHTML = html;
  const kept = window.document.querySelector(".acct-group")!;
  expect(kept.querySelector("h2, h3")?.textContent).toBe("Claude");
  expect(kept.textContent).toContain("Work");
  expect(kept.textContent).toContain("not installed");
  expect(html).not.toContain("Codex");
});

test("with no agent installed, an admin gets a link to add one and a member reads who can", () => {
  const view = { ...page, accounts: [], agents: [] };
  const admins = renderView({ ...view, admin: true });
  expect(admins).toMatch(/href="[^"]*\/workspace\/plugins"[^>]*>Add a coding agent/);
  expect(admins).not.toContain("data-account-add");
  const members = renderView({ ...view, admin: false });
  expect(members).toContain("An admin has to add one.");
  expect(members).not.toContain("Add a coding agent");
  const kept = renderView({ ...view, accounts: [account("A1", "Work")] });
  expect(kept).toContain('data-account-id="A1"');
});

test("an agent added since the last visit is offered on the next one", async () => {
  agents = [];
  const settings = createAgentAccountSettings();
  const offered = async () =>
    (await mount(settings)).querySelector("[data-account-add] select")?.textContent;
  expect(await offered()).toBeUndefined();
  agents = bundledAgents;
  expect(await offered()).toContain("Codex");
});

test("a later visit keeps a choice made while the agents load, and clears an old load error", async () => {
  agents = null;
  const settings = createAgentAccountSettings();
  await mount(settings);
  agents = bundledAgents;
  const root = await mount(settings);
  expect(root.querySelector('[role="alert"]')).toBeNull();
  agents = null;
  await click(root, "A2", "disable");
  expect(root.querySelector('[role="alert"]')).not.toBeNull();
  agents = bundledAgents;
  expect((await mount(settings)).querySelector('[role="alert"]')).toBeNull();
  const answer = globalThis.fetch;
  const held = Promise.withResolvers<void>();
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (String(url).endsWith("/api/agents")) await held.promise;
    return answer(url, init);
  }) as typeof fetch;
  agents = [...bundledAgents, sampleAgent];
  const again = await mount(settings);
  const pick = again.querySelector<HTMLSelectElement>('select[name="agent"]')!;
  pick.value = "opencode";
  pick.dispatchEvent(new window.Event("change", { bubbles: true }) as unknown as Event);
  held.resolve();
  await settle();
  expect(again.querySelector<HTMLSelectElement>('select[name="agent"]')!.value).toBe("opencode");
  expect((await mount(settings)).textContent).toContain(sampleAgent.label);
});

test("when the agents cannot be loaded, accounts stay and are not called removed", async () => {
  agents = null;
  const root = await mount();
  expect(root.querySelector('[role="alert"]')?.textContent).toContain("could not be loaded");
  expect(root.querySelectorAll("[data-account-id]")).toHaveLength(2);
  expect(root.textContent).not.toMatch(/not installed|No coding agent|Add API key/i);
  await click(root, "A1", "open");
  expect(root.querySelector('[data-account-action="disable"]')).not.toBeNull();
});

test("the sign-in choice follows the agent, also after Cancel", async () => {
  agents = [{ ...sampleAgent, signIns: [sampleAgent.signIns[1]!] }, bundledAgents[1]!];
  const root = await mount();
  const pick = (name: string) => root.querySelector<HTMLSelectElement>(`select[name="${name}"]`)!;
  expect([pick("auth").disabled, pick("auth").value]).toEqual([true, "api_key"]);
  pick("agent").value = "codex";
  pick("agent").dispatchEvent(new window.Event("change", { bubbles: true }) as unknown as Event);
  expect(pick("auth").disabled).toBe(false);
  root.querySelector<HTMLElement>("[data-account-add-cancel]")!.click();
  expect(pick("agent").value).toBe("sample-agent");
  expect([pick("auth").disabled, pick("auth").value]).toEqual([true, "api_key"]);
});

test("off workspace agents keep saved accounts but aren't offered for new accounts", () => {
  const html = renderAgentAccountSettings({
    canManage: true,
    accounts: [{ ...account("A1", "Old account"), agent: "opencode" }],
    offAgents: ["opencode", "codex"],
    runners: {},
    busy: null,
    error: null,
    confirm: null,
  });
  expect(html).toContain("Old account");
  expect(html).toContain("Off for this workspace");
  expect(html).not.toContain('<option value="opencode">');
  expect(html).not.toContain('<option value="codex">');
});

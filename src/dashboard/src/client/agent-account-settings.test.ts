import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import { bundledAgents } from "../../../../test/installed-agents-fixture";
import type { AgentSignInView, InstalledAgent } from "../agents";
import {
  renderAgentAccountSettings,
  type AccountsView,
  type CentralAccount,
} from "./agent-account-settings";

const NOW = Date.parse("2026-12-28T12:00:00.000Z");
const account = (id: string, agent: string, change: Partial<CentralAccount> = {}) => ({
  id,
  agent,
  extraUsage: false,
  signingIn: false,
  credential: { refreshedAt: NOW, runner: null },
  usage: null,
  ...change,
});
const render = (accounts: CentralAccount[], change: Partial<AccountsView> = {}) => {
  const { document } = new Window();
  document.body.innerHTML = renderAgentAccountSettings({
    canManage: true,
    accounts,
    providers: [],
    agents: bundledAgents,
    busy: null,
    error: null,
    confirm: null,
    ...change,
  });
  return document.body as unknown as HTMLElement;
};
const options = (page: HTMLElement, agent: string) =>
  [...page.querySelectorAll(`[data-sign-in-options="${agent}"] [data-sign-in-option]`)].map(
    (option) => option.getAttribute("data-sign-in-option"),
  );
const agent = (signIn: Partial<AgentSignInView>): InstalledAgent => {
  const claude = bundledAgents.find(({ id }) => id === "claude")!;
  return { ...claude, signIns: [{ ...claude.signIns[0]!, ...signIn }] };
};

test("an agent without an account shows each way to sign in, in its plugin's words", () => {
  const page = render([]);
  for (const { id, signIns } of bundledAgents) {
    expect(options(page, id)).toEqual(signIns.map((method) => method.id));
    const shown = page.querySelector(`[data-sign-in-options="${id}"]`)!;
    for (const { label, description, link } of signIns) {
      expect(shown.textContent).toContain(label);
      expect(shown.textContent).toContain(description);
      expect(shown.querySelector(`a[href="${link.url}"]`)?.textContent).toBe(link.label);
    }
  }
});

test("a signed-in agent shows its account instead, and a signed-out one keeps its options", () => {
  const page = render([
    account("A1", "claude"),
    account("A2", "codex", { credential: null }),
    account("A3", "opencode", { credential: null, enabled: false }),
  ]);
  expect(options(page, "claude")).toEqual([]);
  expect(options(page, "codex")).toEqual(["device"]);
  expect(options(page, "opencode")).toEqual([]);
  expect(
    page.querySelector('[data-sign-in-options="codex"]')?.getAttribute("data-option-account"),
  ).toBe("A2");
});

test("a viewer who can't manage the accounts gets no way to sign in", () => {
  const page = render([account("A1", "claude")], { canManage: false });
  expect(page.querySelectorAll("[data-sign-in-option], button")).toHaveLength(0);
});

test("a plugin's text can't add markup, and only an https link is drawn", () => {
  const attack = '"><img src=x onerror=alert(1)>';
  for (const url of ["javascript:alert(1)", "http://north.example", "https://a:b@north.example"]) {
    const page = render([], {
      agents: [agent({ label: attack, description: attack, link: { label: attack, url } })],
    });
    expect(page.querySelector("img")).toBeNull();
    expect(page.querySelector('[data-sign-in-options="claude"]')?.textContent).toContain(attack);
    expect(page.querySelector("[data-option-link]")).toBeNull();
  }
});

test("a browser sign-in draws its terms and sign-in page as links only with an https address", () => {
  const browser = (address: string) =>
    render([account("A1", "claude", { credential: null, noticeAccepted: true })], {
      agents: [agent({ kind: "browser", notice: { text: "Terms", url: address } })],
      browser: { id: "A1", url: address },
    });
  const links = (page: HTMLElement) =>
    [...page.querySelectorAll("[data-sign-in-notice] a, [data-sign-in-link]")].map((link) =>
      link.getAttribute("href"),
    );
  expect(links(browser("javascript:alert(1)"))).toEqual([]);
  const url = "https://north.example/terms";
  expect(links(browser(url))).toEqual([url, url]);
});

test("a provider's key row takes its words from the provider's plugin", () => {
  const key = {
    label: "North API key",
    description: "North bills what the work uses.",
    link: { label: "Get a key", url: "https://north.example/keys" },
  };
  const provider = { name: "north", label: "North", saved: false, state: "missing" as const };
  const page = render([], { providers: [{ ...provider, key, agents: ["Claude"] }] });
  const row = page.querySelector("[data-providers]")!;
  expect(row.textContent).toContain("North API key");
  expect(row.textContent).toContain("North bills what the work uses. Works with Claude.");
  expect(row.querySelector("a")?.getAttribute("href")).toBe(key.link.url);
  const gone = render([], { providers: [{ ...provider, key: null, agents: ["Claude"] }] });
  expect(gone.querySelector("[data-providers]")?.textContent).toContain("North");
});

test("an account whose agent isn't installed is still listed and can only be removed", () => {
  const page = render([account("A1", "gone-agent")]);
  const row = page.querySelector('[data-account-id="A1"]')!;
  expect(row.textContent).toContain("Agent not installed");
  expect([...row.querySelectorAll("button")].map((button) => button.dataset.accountAction)).toEqual(
    ["remove"],
  );
});

test("personal accounts leave workspace plugin links in Accounts & payment for both roles", () => {
  const links = (admin: boolean) =>
    render([], { admin }).querySelectorAll('a[href^="/workspace/plugins"]').length;
  expect(links(true)).toBe(0);
  expect(links(false)).toBe(0);
});

test("agent folds keep workspace rules separate from optional sign-ins", () => {
  const page = render([], { requirements: { claude: "api_key", codex: "subscription" } });
  const headings = [...page.querySelectorAll(".acct-group .ds-settings-section")];
  expect(headings.map((n) => n.textContent)).toEqual([
    "Required by your workspace",
    "Optional accounts",
  ]);
  const first = page.querySelector("#personal-agent-claude")!;
  expect(first.hasAttribute("open")).toBe(true);
  expect(first.textContent).toContain("Use a compatible provider key");
  expect(first.querySelector('[aria-label="About Workspace requirement"]')).not.toBeNull();
  expect(first.querySelectorAll("input, button:not(.ds-help-trigger)")).toHaveLength(0);
  expect(page.querySelector("#personal-agent-codex")?.textContent).toContain("Subscription");
  expect(page.querySelector("#personal-agent-opencode")?.closest("section")?.textContent).toContain(
    "Optional accounts",
  );
  expect(options(page, "codex").length).toBeGreaterThan(0);
});

test("only an eligible provider key counts as connected in the fold", () => {
  const page = render([], {
    requirements: { claude: "subscription", codex: "either" },
    expanded: new Set(["codex"]),
    providers: [
      {
        name: "north",
        label: "North",
        saved: true,
        key: null,
        agents: ["Claude", "Codex"],
        state: "ready",
      },
    ],
  });
  expect(page.querySelector("#personal-agent-claude summary")?.textContent).toContain("Sign in");
  expect(page.querySelector("#personal-agent-codex[open] summary")?.textContent).toContain(
    "North · Connected",
  );
  expect(page.querySelectorAll("details[open]")).toHaveLength(1);
});

test("a plan-only rule omits unused key prompts but keeps stored keys removable", () => {
  const provider = {
    name: "north",
    label: "North",
    key: null,
    agents: ["Claude"],
    saved: false,
    state: "missing" as const,
  };
  const requirements = { claude: "subscription" as const };
  expect(
    render([], { requirements, providers: [provider] }).querySelector("[data-providers]"),
  ).toBeNull();
  const saved = render([], {
    requirements,
    providers: [{ ...provider, saved: true, state: "ready" }],
  });
  expect(saved.querySelector('[data-key-action="remove"]')).not.toBeNull();
  expect(saved.querySelector("#personal-agent-claude summary")?.textContent).toContain("Sign in");
});

test("usage shows the share used once per limit, and keeps stale data and overages visible", () => {
  const usage = {
    observedAt: NOW,
    limits: [
      { window: "5-hour", usedPercent: 0, resetsAt: NOW + 3600000 },
      { window: "Weekly", usedPercent: 71.4, resetsAt: null },
    ],
  };
  const card = render([account("one", "claude", { usage })]).querySelector(
    "#personal-agent-claude",
  )!;
  expect(card.textContent?.match(/Signed in/g)).toHaveLength(1);
  expect([...card.querySelectorAll(".meter-label strong")].map((node) => node.textContent)).toEqual(
    ["0% used", "71% used"],
  );
  expect(card.querySelectorAll(".meter-reset")).toHaveLength(1);
  expect(card.querySelector('[aria-label="Weekly usage"]')?.getAttribute("value")).toBe("71.4");
  expect(
    card.querySelector('[data-settings-help="usage"] [role="tooltip"]')?.textContent,
  ).toContain("Last checked");
  const stale = render([
    account("one", "claude", {
      usage: {
        ...usage,
        stale: true,
        limits: [{ window: "Weekly", usedPercent: 110, resetsAt: null }],
      },
    }),
  ]);
  expect(stale.querySelector("[data-usage-warning]")?.textContent).toContain("out of date");
  expect(stale.querySelector("progress")?.getAttribute("value")).toBe("100");
  expect(stale.querySelector("summary")?.textContent).toContain("Limit reached");
  const missing = render([
    account("one", "claude", {
      usage: { ...usage, limits: [], unavailable: "Provider unavailable" },
    }),
  ]);
  expect(missing.querySelector("[data-usage-warning]")?.textContent).toBe("Provider unavailable");
  expect(missing.querySelector("progress")).toBeNull();
});

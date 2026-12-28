import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import { bundledAgents } from "../../../../test/installed-agents-fixture";
import type { AgentSignInView, InstalledAgent } from "../agents";
import {
  renderAgentAccountSettings,
  type AccountsView,
  type CentralAccount,
} from "./agent-account-settings";

const DAY = 86_400_000;
const NOW = Date.parse("2026-12-28T12:00:00.000Z");
const account = (id: string, agent: string, change: Partial<CentralAccount> = {}) => ({
  id,
  agent,
  createdAt: NOW - DAY,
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
    runners: null,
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

test("several accounts of one agent from an older Paws are told apart and can be removed", () => {
  const page = render([
    account("A1", "claude"),
    account("A2", "claude", { createdAt: NOW - DAY - 5 * 60_000 }),
    account("A3", "codex"),
  ]);
  const rows = ["A1", "A2", "A3"].map((id) => page.querySelector(`[data-account-id="${id}"]`)!);
  const added = rows.map((row) => row.querySelector("[data-account-added]")?.textContent);
  expect(added[0]).toStartWith("Added ");
  expect(added[1]).not.toBe(added[0]);
  expect(added[2]).toBeUndefined();
  const removes = rows.map((row) => Boolean(row.querySelector('[data-account-action="remove"]')));
  expect(removes).toEqual([true, true, false]);
  expect(page.textContent).toContain("Remove the ones you don't use.");
});

test("a disabled duplicate doesn't hide how to sign in to the other account", () => {
  const page = render([
    account("A1", "claude", { enabled: false }),
    account("A2", "claude", { credential: null }),
  ]);
  const shown = page.querySelector('[data-sign-in-options="claude"]');
  expect(shown?.getAttribute("data-option-account")).toBe("A2");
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

test("a key from before providers can only be removed", () => {
  const page = render([account("A1", "codex", { oldKey: true })]);
  const row = page.querySelector('[data-account-id="A1"]')!;
  expect(row.textContent).toContain("Not used any more. Save the key under Providers.");
  expect([...row.querySelectorAll("button")].map((button) => button.dataset.accountAction)).toEqual(
    ["remove"],
  );
  expect(options(page, "codex")).toEqual(["device"]);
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

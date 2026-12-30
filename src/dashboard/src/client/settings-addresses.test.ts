import { afterEach, beforeEach, expect, test } from "bun:test";
import { paletteItems } from "./command-palette";
import { matchRoute, routePath } from "./route";
import {
  openableSettingsPages,
  renderSettingsPage,
  searchSettings,
  setSettingsAdmin,
  settingsPageRoute,
  settingsRedirect,
  shownSettingsPage,
  WORKSPACE_PAGES,
} from "./settings-pages";

beforeEach(() => setSettingsAdmin(true));
afterEach(() => setSettingsAdmin(false));

const shownAt = (address: string) => shownSettingsPage(matchRoute(address)!);
const paletteTitles = (query: string) =>
  paletteItems(query)
    .filter((item) => item.group === "Settings")
    .map((item) => item.title);

test("every page of the menu opens at its own address for an admin", () => {
  const addresses = openableSettingsPages().map((page) => {
    const address = routePath(settingsPageRoute(page.id));
    expect([address, settingsRedirect(address), shownAt(address)]).toEqual([
      address,
      null,
      page.id,
    ]);
    return address;
  });
  expect(new Set(addresses).size).toBe(addresses.length);
  for (const address of [
    "/settings/connections",
    "/settings/vm-costs",
    "/workspace/health",
    "/workspace/virtual-machines",
    "/workspace/agent-accounts",
  ])
    expect(addresses).toContain(address);
});

test("an unknown address opens the overview for an admin and the account page for a member", () => {
  expect(settingsRedirect("/workspace/unknown")).toBeNull();
  expect(shownAt("/workspace/unknown")).toBe("overview");
  expect(shownAt("/settings/unknown")).toBe("account");
  setSettingsAdmin(false);
  expect(settingsRedirect("/workspace/unknown")).toBe("/settings/account");
  expect(shownAt("/settings/unknown")).toBe("account");
});

test("a member lands on the account page for every workspace page", () => {
  setSettingsAdmin(false);
  const own = openableSettingsPages().map((page) => page.id as string);
  expect(own).toContain("vm-costs");
  expect(WORKSPACE_PAGES.filter((page) => own.includes(page.id))).toEqual([]);
  expect(settingsRedirect("/workspace")).toBe("/settings/account");
  for (const page of WORKSPACE_PAGES) {
    const address = routePath(settingsPageRoute(page.id));
    expect([address, settingsRedirect(address), shownAt(address)]).toEqual([
      address,
      "/settings/account",
      "account",
    ]);
    expect(renderSettingsPage(page.id)).toBe(renderSettingsPage("account"));
  }
});

test("search shows a member no admin page and no admin section", () => {
  for (const words of ["Prerequisites", "Sign-in requirements", "Test a VM"]) {
    setSettingsAdmin(true);
    expect([words, searchSettings(words).length]).toEqual([words, 1]);
    expect([words, paletteTitles(words).length]).toEqual([words, 1]);
    setSettingsAdmin(false);
    expect([words, searchSettings(words)]).toEqual([words, []]);
    expect([words, paletteTitles(words)]).toEqual([words, []]);
  }
  expect(searchSettings("Agent accounts").map((match) => match.id)).toEqual(["agent-accounts"]);
  expect(renderSettingsPage("virtual-machines")).not.toContain("test-vm");
});

test("search distinguishes personal sign-ins from workspace accounts and payment", () => {
  expect(searchSettings("Agent accounts").map((match) => match.id)).toEqual(
    expect.arrayContaining(["agent-accounts", "required-accounts"]),
  );
  expect(paletteTitles("agent accounts")).toEqual(
    expect.arrayContaining([
      "Settings · Agent accounts",
      "Workspace · Accounts & payment · Agent accounts",
    ]),
  );
  expect(renderSettingsPage("agent-accounts")).toContain('aria-label="Personal settings"');
  expect(renderSettingsPage("agent-accounts")).toContain('<h1 class="sr-only">Agent accounts</h1>');
  expect(renderSettingsPage("required-accounts")).toContain(
    '<h1 class="sr-only">Accounts &amp; payment</h1>',
  );
});

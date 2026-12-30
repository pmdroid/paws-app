import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { bundledAgents } from "../../../../test/installed-agents-fixture";
import { providerKey } from "../../../../test/provider-key-fixture";
import { waitFor } from "../../../../test/wait-for";
import { unmountReactRoots } from "./react-roots";
import { setSettingsAdmin } from "./settings-pages";
import { settleReactWork } from "./settle-react";
import { mountWorkPayer } from "./work-payer";

const GLOBALS = [
  "window",
  "document",
  "Element",
  "HTMLElement",
  "HTMLInputElement",
  "Event",
  "CSS",
  "requestAnimationFrame",
] as const;
const host = globalThis as Record<string, unknown>;
const kept = new Map<string, unknown>();
const realFetch = globalThis.fetch;
const realConfirm = globalThis.confirm;
let page: Window;
let root: HTMLElement;
let payer: string;
let sent: unknown[];
let asked: number;

beforeEach(() => {
  page = new Window({ url: "http://127.0.0.1:8787/workspace/agent-accounts" });
  for (const name of GLOBALS) {
    kept.set(name, host[name]);
    host[name] = name === "window" ? page : (page as unknown as Record<string, unknown>)[name];
  }
  document.head.innerHTML = '<meta name="paws-csrf" content="test">';
  root = document.body.appendChild(document.createElement("div"));
  payer = "member";
  sent = [];
  asked = 0;
  globalThis.confirm = () => {
    asked++;
    return true;
  };
  globalThis.fetch = (async ({ pathname }: URL, init: RequestInit) => {
    if (pathname === "/api/agents") return Response.json({ admin: true, agents: bundledAgents });
    if (init.method === "PUT") {
      const body = JSON.parse(String(init.body)) as { payer: string };
      sent.push(body);
      payer = body.payer;
      return Response.json({ ok: true });
    }
    return Response.json({
      payer,
      machines: true,
      keys: [providerKey("anthropic", "ready", ["Claude"])],
    });
  }) as unknown as typeof fetch;
  setSettingsAdmin(true);
});

afterEach(async () => {
  await settleReactWork();
  await unmountReactRoots();
  globalThis.fetch = realFetch;
  globalThis.confirm = realConfirm;
  setSettingsAdmin(false);
  for (const [name, value] of kept) host[name] = value;
  kept.clear();
  await page.happyDOM.close();
});

const button = (action: string) =>
  root.querySelector<HTMLButtonElement>(`[data-action="${action}"]`);
async function press(action: string) {
  await waitFor(() => button(action) !== null);
  button(action)!.click();
}

test("the switch to the workspace says what happens to members' sign-ins and can be cancelled", async () => {
  mountWorkPayer(root, "http://127.0.0.1:8787");
  await press("workspace");
  await waitFor(() => button("cancel") !== null);
  expect(root.querySelector('[role="alert"]')!.textContent).toContain(
    "Members' own agent sign-ins are removed once their running work ends. If you switch back, they sign in again.",
  );
  await press("cancel");
  await waitFor(() => button("workspace") !== null);
  expect(sent).toEqual([]);

  await press("workspace");
  await press("confirm");
  await waitFor(() => button("member") !== null);
  expect(sent).toEqual([{ payer: "workspace", from: "member" }]);
  expect(asked).toBe(0);
});

test("letting members pay again asks nothing first", async () => {
  payer = "workspace";
  mountWorkPayer(root, "http://127.0.0.1:8787");
  await waitFor(() => button("member") !== null);
  expect(root.textContent).toContain(
    "If you let members pay, work that already started keeps the workspace's keys. If a key stops working, that work goes on with the member's own account once they sign in.",
  );
  await press("member");
  await waitFor(() => button("workspace") !== null);
  expect(sent).toEqual([{ payer: "member", from: "workspace" }]);
  expect(asked).toBe(0);
});

test("admins can open installed agent and provider plugins from workspace payment settings", async () => {
  mountWorkPayer(root, "http://127.0.0.1:8787");
  await waitFor(() => button("workspace") !== null);
  const links = root.querySelectorAll('a[href^="/workspace/plugins/agent-provider/"]');
  expect(links).toHaveLength(bundledAgents.length);
  expect(
    root.querySelector('a[href="/workspace/plugins/inference-provider/anthropic"]'),
  ).not.toBeNull();
});

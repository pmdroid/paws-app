import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { waitFor } from "../../../../test/wait-for";
import { mountHelpers } from "./helper-settings";

const ENGINE = "http://localhost:8787";
const realFetch = globalThis.fetch;
const GLOBALS = ["window", "document", "Element", "HTMLElement", "Event"] as const;
const saved = new Map<string, unknown>();
let page: Window;

beforeEach(() => {
  page = new Window({ url: `${ENGINE}/dashboard/workspace/helpers` });
  for (const name of GLOBALS) {
    saved.set(name, (globalThis as Record<string, unknown>)[name]);
    (globalThis as Record<string, unknown>)[name] =
      name === "window" ? page : (page as unknown as Record<string, unknown>)[name];
  }
  document.head.innerHTML = '<meta name="paws-csrf" content="token-1">';
});

afterEach(async () => {
  globalThis.fetch = realFetch;
  for (const [name, value] of saved) (globalThis as Record<string, unknown>)[name] = value;
  saved.clear();
  await page.happyDOM.close();
});

const base = {
  revision: 1,
  enabled: true,
  status: "ready",
  model: "small-1",
  provider: "south",
  label: "South",
  limit: 3000,
  used: 12,
  providers: [
    { name: "north", label: "North", models: ["large-2", "small-2"], state: "ready" },
    { name: "south", label: "South", models: [], state: "ready" },
    { name: "east", label: "East", models: [], state: "no-key" },
  ],
};

async function mounted(stored: object, answer = () => Response.json(stored)) {
  const puts: unknown[] = [];
  globalThis.fetch = (async (_url, init) => {
    if (init?.method !== "PUT") return Response.json(stored);
    puts.push(JSON.parse(String(init.body)));
    return answer();
  }) as typeof fetch;
  const root = document.createElement("div");
  document.body.append(root);
  mountHelpers(root, ENGINE);
  await waitFor(() => root.querySelector("#helper-form"));
  const field = (id: string) => root.querySelector<HTMLInputElement>("#helper-" + id)!;
  const pick = (provider: string) => {
    field("provider").value = provider;
    field("provider").dispatchEvent(new Event("change", { bubbles: true }));
  };
  const save = () => root.querySelector<HTMLButtonElement>("button[type=submit]")!.click();
  return { root, puts, field, pick, save };
}
const models = (root: HTMLElement) =>
  [...root.querySelectorAll("datalist option")].map((option) => option.getAttribute("value"));

test("the page lists every provider, offers those with a key, and has no field for a key", async () => {
  const { root, puts, field, pick, save } = await mounted({ ...base });
  expect(root.querySelector("input[type=password]")).toBeNull();
  expect([...root.querySelectorAll("option")].map((option) => option.textContent)).toEqual([
    "North",
    "South",
    "East (needs a workspace key)",
  ]);
  const east = root.querySelector<HTMLOptionElement>('option[value="east"]')!;
  expect(east.disabled).toBe(true);
  expect(root.textContent).toContain("East needs an API key of the workspace first.");
  expect(root.textContent).toContain("The workspace's provider key pays for them");
  expect(field("model").value).toBe("small-1");
  expect(models(root)).toEqual([]);
  pick("north");
  expect(field("model").value).toBe("");
  expect(models(root)).toEqual(["large-2", "small-2"]);
  field("model").value = "small-2";
  save();
  await waitFor(() => root.textContent?.includes("Helper settings saved."));
  expect(puts).toEqual([
    { revision: 1, provider: "north", model: "small-2", limit: 3000, enabled: true },
  ]);
  expect(models(root)).toEqual([]);
});

test("a refused choice keeps what was typed, and a conflict shows the latest values", async () => {
  const stored = { ...base };
  let status = 400;
  const { root, field, save } = await mounted(stored, () =>
    Response.json({ error: status === 400 ? "model" : "conflict" }, { status }),
  );
  field("model").value = "unknown";
  save();
  await waitFor(() => root.textContent?.includes("Choose one of the provider's models."));
  expect(field("model").value).toBe("unknown");
  expect(root.querySelector("fieldset")!.disabled).toBe(false);
  status = 409;
  stored.model = "another-admin";
  save();
  await waitFor(() => root.textContent?.includes("Another admin"));
  expect(field("model").value).toBe("another-admin");
});

test("the page names the missing key and links to where it is fixed", async () => {
  const [north, south] = base.providers.map((entry) => ({ ...entry, state: "no-key" }));
  const plan = { name: "plan", label: "Plan", models: [], state: "takes-no-key" };
  const none = await mounted({
    ...base,
    ...{ status: "no-provider", provider: null, label: null, model: "" },
    providers: [north, south, plan],
  });
  expect(none.root.textContent).toContain(
    "North and South need an API key of the workspace first.",
  );
  expect(none.root.textContent).toContain("Plan takes only a plan login");
  const target = (root: HTMLElement) =>
    root.querySelector("p[role=status] a")?.getAttribute("href") ?? "";
  expect(target(none.root)).toEndWith("/workspace/agent-accounts");
  expect(none.root.querySelector("select")).toBeNull();

  const missing = { ...base, providers: [base.providers[0], south] };
  const removed = await mounted({ ...missing, status: "no-key" });
  expect(removed.root.textContent).toContain("The workspace has no South key.");
  expect(target(removed.root)).toEndWith("/workspace/agent-accounts");
  expect(removed.field("provider").value).toBe("south");

  const refused = await mounted({ ...base, status: "refused" });
  expect(refused.root.textContent).toContain("South refused the workspace's key.");
  expect(target(refused.root)).toEndWith("/workspace/agent-accounts");

  const off = await mounted({
    ...base,
    ...{ status: "provider-off", label: "<b>South</b>" },
    providers: [base.providers[0], { ...south, label: "<b>South</b>", state: "provider-off" }],
  });
  expect(off.root.textContent).toContain("<b>South</b> is off in this workspace.");
  expect(target(off.root)).toEndWith("/workspace/plugins");
});

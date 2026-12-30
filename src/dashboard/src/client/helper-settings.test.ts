import { settleReactWork } from "./settle-react";
import { unmountReactRoots } from "./react-roots";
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
  await settleReactWork();
  await unmountReactRoots();
  globalThis.fetch = realFetch;
  for (const [name, value] of saved) (globalThis as Record<string, unknown>)[name] = value;
  saved.clear();
  await page.happyDOM.close();
});

const base = {
  defaultProvider: { name: "north", label: "North" },
  revision: 1,
  enabled: true,
  status: "ready",
  model: "small-1",
  embeddingModel: null,
  provider: "south",
  label: "South",
  limit: 3000,
  used: 12,
  providers: [
    {
      embeddingModels: [],
      name: "north",
      label: "North",
      models: ["large-2", "small-2"],
      state: "ready",
    },
    {
      embeddingModels: ["south-vector-v2", "other"],
      name: "south",
      label: "South",
      models: [],
      state: "ready",
    },
    { embeddingModels: [], name: "east", label: "East", models: [], state: "no-key" },
  ],
};

async function mounted(stored: object, answer = () => Response.json(stored), workspace = false) {
  const puts: unknown[] = [];
  globalThis.fetch = (async (_url, init) => {
    if (init?.method !== "PUT") return Response.json(stored);
    puts.push(JSON.parse(String(init.body)));
    return answer();
  }) as typeof fetch;
  const root = document.createElement("div");
  if (workspace) {
    document.body.innerHTML =
      '<div class="ws-layout"><div class="settings-body"><div id="workspace-save"></div></div><div data-ws-summary></div></div>';
    document.querySelector(".settings-body")!.prepend(root);
  } else document.body.append(root);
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
  expect(
    [...root.querySelectorAll("#helper-provider option")].map((option) => option.textContent),
  ).toEqual(["North", "South", "East (needs a workspace key)"]);
  const east = root.querySelector<HTMLOptionElement>('option[value="east"]')!;
  expect(east.disabled).toBe(true);
  expect(root.textContent).toContain("East needs an API key of the workspace first.");
  expect(
    root.querySelector('[data-settings-help="Workspace key"] [role="tooltip"]')?.textContent,
  ).toContain("The workspace's provider key pays for them");
  expect(root.querySelector("#helper-limit-hint")?.textContent).toContain("tokens used this month");
  expect(root.querySelector("#helper-embedding-hint")?.textContent).toContain(
    "erases stored embeddings",
  );
  expect(field("model").value).toBe("small-1");
  expect(models(root)).toEqual([]);
  pick("north");
  expect(field("model").value).toBe("");
  expect(models(root)).toEqual(["large-2", "small-2"]);
  field("model").value = "small-2";
  save();
  await waitFor(() => root.textContent?.includes("Helper settings saved."));
  expect(puts).toEqual([
    {
      revision: 1,
      embeddingModel: null,
      provider: "north",
      model: "small-2",
      limit: 3000,
      enabled: true,
    },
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

test("embedding consent belongs to one provider and requires an explicit choice", async () => {
  const { root, field, save, pick, puts } = await mounted(base);
  expect(field("embedding").value).toBe("");
  expect(root.textContent).toContain("past and future sessions");
  field("embedding").value = "south-vector-v2";
  save();
  await waitFor(() => root.textContent?.includes("Helper settings saved."));
  expect(puts[0]).toMatchObject({
    embeddingModel: "south-vector-v2",
    provider: "south",
  });
  field("embedding").value = "other";
  pick("north");
  expect(field("embedding").value).toBe("");
  expect(field("embedding").disabled).toBe(true);
  pick("south");
  expect(field("embedding").disabled).toBe(false);
  expect(field("embedding").value).toBe("");
});

test("a missing model stays visible across unrelated saves and returns when its provider is restored", async () => {
  const old = { ...base, embeddingModel: "south-vector-v2" };
  const missing = await mounted({
    ...old,
    status: "not-installed",
    providers: [base.providers[0]],
  });
  expect(missing.field("embedding").value).toBe(old.embeddingModel);
  expect(missing.root.textContent).toContain("Keyword search still works");
  missing.save();
  await waitFor(() => missing.puts.length > 0);
  expect(missing.puts[0]).toMatchObject({ embeddingModel: old.embeddingModel });
  const restored = await mounted(old);
  expect(restored.field("embedding").value).toBe(old.embeddingModel);
  expect(restored.root.textContent).not.toContain("(unavailable)");
  restored.pick("north");
  expect(restored.root.textContent).toContain("no compatible embedding model");
  expect(restored.field("embedding").value).toBe("");
});

test("a package without helper capabilities still explains how to restore the saved choice", async () => {
  const { root } = await mounted({
    ...base,
    status: "no-helpers",
    providers: [{ ...base.providers[1], state: "no-helpers" }],
  });
  expect(root.textContent).toContain("Update South");
  expect(root.querySelector("a")?.href).toEndWith("/workspace/plugins");
});

test("first setup preselects only the default provider with a workspace API key", async () => {
  const first = {
    ...base,
    status: "no-provider",
    label: null,
    provider: null,
    model: "",
    defaultProvider: { name: "south", label: "South" },
  };
  const { root, field, puts } = await mounted(first);
  expect(field("provider").value).toBe("south");
  expect(field("model").value).toBe("");
  expect(field("embedding").value).toBe("");
  expect(field("embedding").disabled).toBe(false);
  expect(puts).toHaveLength(0);
  expect(root.textContent).toContain("South is the default");
  expect(root.textContent).toContain("workspace API key");
  const missing = await mounted({ ...first, providers: [base.providers[0]] });
  expect(missing.field("provider").value).toBe("");
  expect(missing.root.textContent).toContain("Install the default provider");
  const noKey = await mounted({
    ...first,
    providers: [base.providers[0], { ...base.providers[1], state: "no-key" }],
  });
  expect(noKey.field("provider").value).toBe("");
  expect(noKey.root.textContent).toContain("South needs an API key");
  expect(noKey.root.querySelector<HTMLOptionElement>('option[value="south"]')!.disabled).toBe(true);
});

test("the workspace bar discards helper edits and retries a rejected save with the draft intact", async () => {
  let rejected = true;
  const { field, puts, root } = await mounted(
    base,
    () =>
      rejected
        ? Response.json({ error: "model" }, { status: 400 })
        : Response.json({ ...base, model: "custom" }),
    true,
  );
  const editModel = () => {
    field("model").value = "custom";
    field("model").dispatchEvent(new Event("input", { bubbles: true }));
  };
  const save = () => document.querySelector<HTMLButtonElement>("#helper-save")!;
  expect(save().disabled).toBe(true);
  expect(document.querySelector("[data-ws-summary]")?.textContent).toContain("Token usage");
  expect(root.querySelector("button[type=submit]")).toBeNull();
  editModel();
  await waitFor(() => document.querySelector("#helper-discard"));
  document.querySelector<HTMLButtonElement>("#helper-discard")!.click();
  await waitFor(() => field("model").value === base.model && save().disabled);
  expect(puts).toHaveLength(0);
  editModel();
  await waitFor(() => !save().disabled);
  save().click();
  await waitFor(() => document.querySelector("#helper-feedback [role=alert]"));
  expect(field("model").value).toBe("custom");
  rejected = false;
  save().click();
  await waitFor(() =>
    document.querySelector("#helper-feedback")?.textContent?.includes("Helper settings saved."),
  );
  expect(puts).toHaveLength(2);
  expect(save().disabled).toBe(true);
  expect(root.querySelector("form")?.dataset.workspaceDetail).toBe("custom");
});

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { setWorkspaceReader, workspaceReader, standaloneWorkspace } from "./workspace-identity";
import { Window } from "happy-dom";
import { unmountReactRoots } from "./react-roots";
import { NEW_WORK_PANEL, workPanelButton } from "./work-panel";
import {
  createNewWorkSubmit,
  NEW_WORK_API_PATH,
  parseNewWorkOptions,
  parseProposals,
  renderChosenFiles,
  renderNewWork,
  startLabel,
  createNewWork,
  type NewWorkFields,
  type NewWorkSend,
} from "./new-work";

const fields: NewWorkFields = {
  title: "Sort widgets",
  brief: "Add a colour sort.",
  acceptanceCriteria: "",
  repository: "acme/widgets",
};

type Sent = { path: string; init: RequestInit };

function stubFetch(answers: (() => Promise<Response>)[]) {
  const sent: Sent[] = [];
  const send: NewWorkSend = (path, init) => {
    sent.push({ path, init });
    const next = answers.shift();
    if (!next) throw new Error("no answer left");
    return next();
  };
  return { sent, send };
}

const json = (body: unknown, status: number) => async () => Response.json(body, { status });

describe("New work form", () => {
  test("is offered only to a person who may start work", () => {
    expect(parseNewWorkOptions({ canStart: false, repositories: ["a/b"] })).toBeNull();
    expect(parseNewWorkOptions(null)).toBeNull();
    expect(parseNewWorkOptions({ canStart: true, repositories: ["acme/widgets"] })).toEqual({
      repositories: ["acme/widgets"],
    });
  });

  test("lists every repository with Choose later first, and escapes names", () => {
    const html = renderNewWork({
      repositories: ["acme/<b>gadgets", "acme/widgets"],
    });
    expect(html).toContain('<option value="" selected>Choose later</option>');
    expect(html).toContain("acme/&lt;b&gt;gadgets");
    expect(html).not.toContain("<b>gadgets");
    expect(html).not.toContain('name="mode"');
  });

  test("the button beside waiting work says what it does", () => {
    const labels = (["creating", "lost", "stopped"] as const).map((state) =>
      startLabel({ state, line: "" }),
    );
    expect([startLabel(undefined), ...labels]).toEqual([
      "Start",
      "Try now",
      "Name the issue",
      "Start",
    ]);
  });

  test("preselects the only repository", () => {
    const html = renderNewWork({ repositories: ["acme/widgets"] });
    expect(html).toContain('<option value="">Choose later</option>');
    expect(html).toContain('<option selected value="acme/widgets">');
  });

  test("offers the proposal priority and orders proposals high to low, then key", () => {
    const html = renderNewWork({ repositories: ["acme/widgets"] });
    expect(html).toContain("Priority");
    expect(html).toContain('<option value="high">High</option>');
    expect(html).toContain('<option value="normal" selected>Normal</option>');
    expect(html).toContain('<option value="low">Low</option>');
    const proposals = parseProposals({
      proposals: [
        {
          itemId: "01C",
          key: "PAWS-3",
          version: 0,
          title: "Low one",
          brief: "b",
          acceptanceCriteria: null,
          repository: null,
          proposedPriority: "low",
          proposedByName: "Bo",
        },
        {
          itemId: "01B",
          key: "PAWS-2",
          version: 0,
          title: "Normal one",
          brief: "b",
          acceptanceCriteria: null,
          repository: null,
          proposedPriority: "normal",
          proposedByName: "Bo",
        },
        {
          itemId: "01A",
          key: "PAWS-1",
          version: 0,
          title: "High one",
          brief: "b",
          acceptanceCriteria: null,
          repository: null,
          proposedPriority: "high",
          proposedByName: "Ada",
        },
      ],
    });
    expect(proposals.map((proposal) => proposal.itemId)).toEqual(["01A", "01B", "01C"]);
  });

  test("a double submit sends one request with the CSRF header and the client token", async () => {
    let finish: (response: Response) => void = () => undefined;
    const { sent, send } = stubFetch([
      () => new Promise<Response>((resolve) => (finish = resolve)),
    ]);
    const submit = createNewWorkSubmit(
      send,
      () => "csrf-1",
      () => "token-1",
    );
    const first = submit(fields);
    const second = submit(fields);
    finish(Response.json({ itemId: "01J", key: "PAWS-1", created: true }, { status: 201 }));
    expect(await first).toEqual({ ok: true, key: "PAWS-1" });
    expect(await second).toEqual({ ok: true, key: "PAWS-1" });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.path).toBe(NEW_WORK_API_PATH);
    expect((sent[0]!.init.headers as Record<string, string>)["x-paws-csrf"]).toBe("csrf-1");
    expect(JSON.parse(sent[0]!.init.body as string)).toEqual({
      clientToken: "token-1",
      title: "Sort widgets",
      brief: "Add a colour sort.",
      acceptanceCriteria: null,
      repository: "acme/widgets",
      proposedPriority: "normal",
    });
  });

  test("a retry after a refusal keeps the token, and the next work gets a new one", async () => {
    const tokens = ["token-1", "token-2"];
    const { sent, send } = stubFetch([
      json({ error: "Add a <b>title</b>." }, 400),
      json({ itemId: "01J", key: "PAWS-1", created: true }, 201),
      json({ itemId: "01K", key: "PAWS-2", created: true }, 201),
    ]);
    const submit = createNewWorkSubmit(
      send,
      () => "csrf",
      () => tokens.shift()!,
    );
    expect(await submit(fields)).toEqual({ ok: false, error: "Add a <b>title</b>." });
    expect(await submit(fields)).toEqual({ ok: true, key: "PAWS-1" });
    expect(await submit({ ...fields, repository: "" })).toEqual({ ok: true, key: "PAWS-2" });
    const bodies = sent.map((entry) => JSON.parse(entry.init.body as string));
    expect(bodies.map((body) => body.clientToken)).toEqual(["token-1", "token-1", "token-2"]);
    expect(bodies[2].repository).toBeNull();
  });

  test("work that stayed saved after a refusal is not sent again with other text", async () => {
    const tokens = ["token-1", "token-2"];
    const waits = { message: "The work waits for a yes.", path: "/dashboard/workflows/runs/1" };
    const { sent, send } = stubFetch([
      json({ error: "Two flows fit.", saved: "PAWS-1" }, 409),
      json({ itemId: "01K", key: "PAWS-2", created: false, admission: "accepted", waits }, 200),
    ]);
    const submit = createNewWorkSubmit(
      send,
      () => "csrf",
      () => tokens.shift()!,
    );
    expect(await submit(fields)).toEqual({ ok: false, error: "Two flows fit.", saved: "PAWS-1" });
    expect(await submit(fields)).toEqual({
      ...{ ok: true, key: "PAWS-2", admission: "accepted", waits },
    });
    const bodies = sent.map((entry) => JSON.parse(entry.init.body as string));
    expect(bodies.map((body) => body.clientToken)).toEqual(["token-1", "token-2"]);
  });

  test("a network error says Paws could not be reached", async () => {
    const { send } = stubFetch([() => Promise.reject(new Error("offline"))]);
    const submit = createNewWorkSubmit(
      send,
      () => "csrf",
      () => "token",
    );
    expect(await submit(fields)).toEqual({ ok: false, error: "Could not reach Paws. Try again." });
  });

  test("attached files go as a multipart form with the fields in work", async () => {
    const { sent, send } = stubFetch([json({ itemId: "01J", key: "PAWS-1", created: true }, 201)]);
    const submit = createNewWorkSubmit(
      send,
      () => "csrf",
      () => "token-1",
    );
    const file = new File(["# Q3"], "report.md", { type: "text/markdown" });
    expect(await submit({ ...fields, files: [file] })).toEqual({ ok: true, key: "PAWS-1" });
    const init = sent[0]!.init;
    expect(init.headers as Record<string, string>).toEqual({ "x-paws-csrf": "csrf" });
    const body = init.body as FormData;
    expect(JSON.parse(body.get("work") as string)).toMatchObject({
      clientToken: "token-1",
      title: "Sort widgets",
    });
    const sentFile = body.get("file") as File;
    expect(sentFile.name).toBe("report.md");
    expect(await sentFile.text()).toBe("# Q3");
  });

  test("offers a file field that takes several files", () => {
    const html = renderNewWork({ repositories: [] });
    expect(html).toMatch(/<input type="file" [^>]*name="file"[^>]* multiple/);
  });
});

describe("New work panel", () => {
  const ENGINE = "http://127.0.0.1:8787";
  const GLOBALS = [
    "window",
    "document",
    "location",
    "Element",
    "HTMLElement",
    "Event",
    "FormData",
  ] as const;
  const saved = new Map<string, unknown>();
  const realFetch = globalThis.fetch;
  let window: Window;
  let refuse: (() => Response) | null;
  let opened: string[];

  beforeEach(() => {
    window = new Window({ url: `${ENGINE}/dashboard/issues` });
    for (const name of GLOBALS) {
      saved.set(name, (globalThis as Record<string, unknown>)[name]);
      (globalThis as Record<string, unknown>)[name] =
        name === "window" ? window : (window as unknown as Record<string, unknown>)[name];
    }
    refuse = null;
    opened = [];
    globalThis.fetch = (async (_url: URL | string, init?: RequestInit) =>
      init?.method === "POST"
        ? (refuse?.() ?? Response.json({ key: "PAWS-1" }, { status: 201 }))
        : Response.json({
            canStart: true,
            repositories: ["acme/web"],
          })) as unknown as typeof fetch;
  });

  afterEach(async () => {
    await unmountReactRoots();
    globalThis.fetch = realFetch;
    for (const [name, value] of saved) (globalThis as Record<string, unknown>)[name] = value;
    await window.happyDOM.close();
  });

  async function until(ready: () => boolean) {
    while (!ready()) await new Promise((resolve) => setTimeout(resolve, 0));
  }

  async function mounted() {
    document.body.innerHTML = `<div id="new-work" hidden></div>${workPanelButton(NEW_WORK_PANEL, "New work", "c")}`;
    const root = document.getElementById("new-work")!;
    const button = document.querySelector<HTMLElement>("[data-panel-open]")!;
    const form = createNewWork(async (key) => void opened.push(key));
    form.mount(root, ENGINE, "live");
    expect(button.hidden).toBe(true);
    await until(() => root.querySelector("form") !== null);
    root.querySelector<HTMLInputElement>('[name="title"]')!.value = "Sort widgets";
    return { root, button, form };
  }

  const start = (root: HTMLElement) =>
    root.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));

  test("the toolbar button opens the panel and shows only on pages that offer it", async () => {
    const { root, button, form } = await mounted();
    expect(button.hidden).toBe(false);
    expect(button.getAttribute("popovertarget")).toBe(NEW_WORK_PANEL);
    expect(root.querySelector(`#${NEW_WORK_PANEL}`)?.hasAttribute("popover")).toBe(true);
    form.mount(root, ENGINE, "live", false);
    expect(button.hidden).toBe(true);
    form.mount(root, ENGINE, "live");
    expect(button.hidden).toBe(false);
    expect(root.querySelector<HTMLInputElement>('[name="title"]')!.value).toBe("Sort widgets");
  });

  test("a refusal shows its reason and keeps the form, and a start clears it", async () => {
    const { root } = await mounted();
    const error = root.querySelector<HTMLElement>("[data-panel-error]")!;
    expect(error.hidden).toBe(true);
    refuse = () => Response.json({ error: "Add a <b>title</b>." }, { status: 400 });
    start(root);
    await until(() => !error.hidden);
    expect(error.querySelector('[role="alert"]')?.textContent).toBe("Add a <b>title</b>.");
    expect(root.querySelector<HTMLInputElement>('[name="title"]')!.value).toBe("Sort widgets");
    refuse = null;
    start(root);
    await until(() => opened.length > 0);
    expect(opened).toEqual(["PAWS-1"]);
    expect(error.hidden).toBe(true);
    expect(root.querySelector<HTMLInputElement>('[name="title"]')!.value).toBe("");
  });

  describe("on a local Paws", () => {
    const REFUSAL = "Paws changes code, so it needs a repository.";
    type Folder = { id: string; name: string; branch: string };
    let local: {
      refusal: string | null;
      missing: string[];
      empty: boolean;
      folders: Folder[];
    };
    let shown: number;
    let changes: { method: string; path: string; body: unknown }[];
    let refusal: string | null;
    let lists: Record<string, unknown>;
    let listed: (string | null)[];
    let repositories: string[];

    beforeEach(() => {
      local = {
        refusal: REFUSAL,
        missing: ["agent", "machine"],
        empty: true,
        folders: [],
      };
      shown = 0;
      changes = [];
      refusal = null;
      const answer = globalThis.fetch;
      lists = {};
      listed = [];
      repositories = [];
      globalThis.fetch = (async (url: URL | string, init?: RequestInit) => {
        if (String(url) === "/api/local-repositories/browse") {
          const { path } = JSON.parse(String(init?.body));
          listed.push(path);
          const list = lists[path ?? "home"];
          return list
            ? Response.json(list)
            : Response.json({ error: "Paws found no folder there." }, { status: 400 });
        }
        if (String(url).startsWith("/api/local-repositories")) return changeFolders(url, init);
        if (init?.method === "POST")
          return Response.json(
            { ...JSON.parse(String(init.body)), itemId: "01J", key: "PAWS-1", version: 0 },
            { status: 201 },
          );
        if (String(url) !== "/api/work") return await answer(url, init);
        return Response.json({ canStart: true, repositories, local });
      }) as unknown as typeof fetch;
      (window.HTMLElement.prototype as unknown as { showPopover: () => void }).showPopover = () =>
        void shown++;
    });

    // Why: Answers as Paws does, so the form's next read shows the change.
    function changeFolders(url: URL | string, init?: RequestInit): Response {
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      changes.push({ method: init?.method ?? "GET", path: String(url), body });
      if (refusal) return Response.json({ error: refusal, reason: "bare" }, { status: 400 });
      if (init?.method === "DELETE") {
        const id = decodeURIComponent(String(url).split("/").at(-1)!);
        local.folders = local.folders.filter((folder) => folder.id !== id);
        if (!local.folders.length) local.refusal = REFUSAL;
        return Response.json({ ok: true });
      }
      local.refusal = null;
      local.folders = [...local.folders, WIDGETS];
      return Response.json(WIDGETS, { status: 201 });
    }

    const WIDGETS = { id: "local:01W", name: "widgets", branch: "master" };
    const SITE = { id: "local:01S", name: "<i>site", branch: "main" };
    const choices = (root: HTMLElement, name: string) => {
      const select = root.querySelector<HTMLSelectElement>(`[name="${name}"]`)!;
      return {
        value: select.value,
        options: [...select.options].map((option) => option.textContent),
      };
    };
    const statusOf = (root: HTMLElement) =>
      root.querySelector<HTMLElement>("[data-panel-status]")!.textContent;
    const press = (root: HTMLElement, selector: string) =>
      root.querySelector<HTMLButtonElement>(selector)!.click();

    test("a folder that is added is chosen at once, and work can start on it", async () => {
      const { root } = await mounted();
      root.querySelector<HTMLInputElement>('[name="title"]')!.value = "Sort widgets";
      root.querySelector<HTMLInputElement>("[data-folder-path]")!.value = " /home/ada/widgets ";
      press(root, '[data-folder-action="add"]');
      await until(() => statusOf(root)?.startsWith("Added") === true);
      expect(changes).toEqual([
        {
          method: "POST",
          path: "/api/local-repositories",
          body: { path: "/home/ada/widgets", branch: null },
        },
      ]);
      expect(statusOf(root)).toBe("Added widgets. Only committed work is copied.");
      expect(choices(root, "repository")).toEqual({
        value: WIDGETS.id,
        options: ["Choose later", "widgets (branch master)"],
      });
      expect(root.textContent).not.toContain(REFUSAL);
      expect(root.querySelector<HTMLInputElement>('[name="title"]')!.value).toBe("Sort widgets");
      expect(root.querySelector<HTMLInputElement>("[data-folder-path]")!.value).toBe("");
      press(root, "[data-new-work-discard]");
      expect(root.querySelector<HTMLInputElement>('[name="title"]')!.value).toBe("");
    });

    test("with a GitHub repository, the form says where Paws opens a pull request", async () => {
      repositories = ["acme/web"];
      local.refusal = null;
      const alone = await mounted();
      expect(choices(alone.root, "repository").options).toEqual(["Choose later", "acme/web"]);
      expect(alone.root.textContent).not.toContain(REFUSAL);
      local.folders = [WIDGETS];
      const { root } = await mounted();
      expect(choices(root, "repository").options).toEqual([
        "Choose later",
        "acme/web",
        "widgets (branch master)",
      ]);
      expect(root.textContent).toContain("In a repository, Paws opens a pull request.");
    });

    test("a folder that Paws refuses shows the reason and keeps what was typed", async () => {
      refusal = "This is a bare repository.";
      const { root } = await mounted();
      press(root, '[data-folder-action="add"]');
      const error = root.querySelector<HTMLElement>('[role="alert"]')!;
      await until(() => !error.hidden);
      expect(error.textContent).toContain("Give the folder's full path.");
      expect(changes).toEqual([]);
      root.querySelector<HTMLInputElement>("[data-folder-path]")!.value = "/srv/widgets.git";
      root.querySelector<HTMLInputElement>("[data-folder-branch]")!.value = "next";
      press(root, '[data-folder-action="add"]');
      await until(() => error.textContent?.includes("bare") === true);
      expect(changes[0]!.body).toEqual({ path: "/srv/widgets.git", branch: "next" });
      expect(root.querySelector<HTMLInputElement>("[data-folder-path]")!.value).toBe(
        "/srv/widgets.git",
      );
    });

    const entry = (path: string, more: Record<string, unknown> = {}) => ({
      name: path.split("/").at(-1),
      path,
      open: true,
      git: false,
      refusal: null,
      added: false,
      ...more,
    });
    const rows = (root: HTMLElement) =>
      [...root.querySelectorAll<HTMLElement>("[data-folder-row]")].map((row) => row.textContent);
    const here = (root: HTMLElement) =>
      root.querySelector<HTMLElement>("[data-folder-here]")?.textContent;
    const openAt = (path: string) => `[data-folder-action="open"][data-folder-at="${path}"]`;

    function folderLists() {
      lists = {
        home: {
          folder: entry("/home/ada"),
          parent: "/home",
          folders: [entry("/home/ada/code"), entry("/home/ada/<i>notes")],
          more: false,
        },
        "/home/ada/code": {
          folder: entry("/home/ada/code"),
          parent: "/home/ada",
          folders: [
            entry("/home/ada/code/closed", { open: false, refusal: "Not allowed." }),
            entry("/home/ada/code/linked", { git: true, refusal: "Its data is elsewhere." }),
            entry("/home/ada/code/site", { git: true, added: true }),
            entry("/home/ada/code/widgets", { git: true }),
          ],
          more: true,
        },
      };
    }

    test("a Git folder that is picked from the list is added and chosen", async () => {
      folderLists();
      const { root } = await mounted();
      press(root, '[data-folder-action="browse"]');
      await until(() => here(root) === "/home/ada");
      expect(rows(root)).toEqual(["code", "<i>notes"]);
      expect(root.querySelector("[data-folder-picker] i")).toBeNull();
      expect(root.querySelector('[data-folder-action="pick"]')).toBeNull();
      press(root, openAt("/home/ada/code"));
      await until(() => here(root) === "/home/ada/code");
      expect(rows(root)).toEqual([
        "closedNot allowed.",
        "linkedGit folderCan't be usedIts data is elsewhere.",
        "siteGit folderAdded",
        "widgetsGit folderUse",
      ]);
      expect(root.querySelector(openAt("/home/ada/code/closed"))).toBeNull();
      expect(root.textContent).toContain("There are more folders here.");
      expect(root.querySelector(openAt("/home/ada"))?.textContent).toBe("Up");
      const picks = root.querySelectorAll<HTMLButtonElement>('[data-folder-action="pick"]');
      expect(picks.length).toBe(1);
      root.querySelector<HTMLInputElement>("[data-folder-branch]")!.value = "next";
      picks[0]!.click();
      await until(() => statusOf(root)?.startsWith("Added") === true);
      expect(changes).toEqual([
        {
          method: "POST",
          path: "/api/local-repositories",
          body: { path: "/home/ada/code/widgets", branch: "next" },
        },
      ]);
      expect(choices(root, "repository").value).toBe(WIDGETS.id);
      expect(here(root)).toBeUndefined();
      press(root, '[data-folder-action="browse"]');
      await until(() => here(root) === "/home/ada/code");
      expect(document.activeElement).toBe(root.querySelector("[data-folder-here]"));
      expect(listed).toEqual([null, "/home/ada/code", "/home/ada/code"]);
      press(root, "[data-new-work-discard]");
    });

    test("a folder that Paws refuses or no longer finds leaves the list as it is", async () => {
      folderLists();
      const { root } = await mounted();
      press(root, '[data-folder-action="browse"]');
      await until(() => here(root) === "/home/ada");
      const error = root.querySelector<HTMLElement>('[role="alert"]')!;
      press(root, openAt("/home/ada/<i>notes"));
      await until(() => error.textContent?.includes("Paws found no folder there.") === true);
      expect(document.activeElement).toBe(root.querySelector(openAt("/home/ada/<i>notes")));
      expect(statusOf(root)).toBe("");
      expect(rows(root)).toEqual(["code", "<i>notes"]);
      press(root, openAt("/home/ada/code"));
      await until(() => here(root) === "/home/ada/code");
      refusal = "This branch has submodules.";
      press(root, '[data-folder-action="pick"]');
      await until(() => error.textContent?.includes("submodules") === true);
      expect(here(root)).toBe("/home/ada/code");
      press(root, '[data-folder-action="close"]');
      expect(here(root)).toBeUndefined();
      expect(root.querySelector('[data-folder-action="browse"]')).not.toBeNull();
    });

    test("removing the last folder says again that a repository is needed", async () => {
      local = { refusal: null, missing: [], empty: false, folders: [WIDGETS, SITE] };
      const { root } = await mounted();
      expect(choices(root, "repository")).toEqual({
        value: "",
        options: ["Choose later", "widgets (branch master)", "<i>site (branch main)"],
      });
      expect(root.querySelector("i")).toBeNull();
      press(root, `[data-local-folder="${WIDGETS.id}"] button`);
      await until(() => root.querySelectorAll("[data-local-folder]").length === 1);
      expect(changes[0]).toMatchObject({
        method: "DELETE",
        path: "/api/local-repositories/local%3A01W",
      });
      await until(() => statusOf(root)?.startsWith("Removed") === true);
      press(root, `[data-local-folder="${SITE.id}"] button`);
      await until(() => root.textContent?.includes(REFUSAL) === true);
      expect(choices(root, "repository").options).toEqual(["Choose later"]);
    });

    const missing = (root: HTMLElement) =>
      root.querySelector<HTMLElement>("[data-new-work-missing]")!;

    test("without a folder the form says that work needs a repository", async () => {
      const { root } = await mounted();
      expect(root.textContent).toContain(REFUSAL);
      expect(root.textContent).toContain("Add a folder of this computer below");
    });

    test("it opens by itself once while nothing was saved or started", async () => {
      const { root, form } = await mounted();
      expect(shown).toBe(1);
      form.mount(root, ENGINE, "live", false);
      form.mount(root, ENGINE, "live");
      expect(shown).toBe(1);
      local.empty = false;
      await mounted();
      expect(shown).toBe(1);
    });

    test("it names what is missing to run work, and looks again when it opens", async () => {
      const { root } = await mounted();
      const links = [...missing(root).querySelectorAll("a")].map((link) => [
        link.textContent,
        link.getAttribute("href"),
      ]);
      expect(links).toEqual([
        ["an agent account", "/settings/agent-accounts"],
        ["a machine to run on", "/workspace/virtual-machines"],
      ]);
      root.querySelector<HTMLTextAreaElement>('[name="brief"]')!.value = "Saved brief";
      root.querySelector<HTMLButtonElement>("[data-new-work-save]")!.click();
      const status = root.querySelector<HTMLElement>("[data-panel-status]")!;
      await until(() => status.textContent !== "");
      expect(status.textContent).toBe(
        "Added to backlog. It can start once Paws has what it needs to run.",
      );
      local = { ...local, missing: [] };
      const toggle = Object.assign(new Event("toggle"), { newState: "open" });
      root.querySelector(".work-panel")!.dispatchEvent(toggle);
      await until(() => missing(root).textContent === "");
    });
  });

  test("chosen files show their name and size as text", () => {
    const html = renderChosenFiles([{ name: "<b>leads.csv", size: 3200 }]);
    expect(html).toContain("&lt;b&gt;leads.csv");
    expect(html).toContain("3 KB");
  });

  test("changing readers discards saved proposals and the open form before fetching new permissions", async () => {
    const previous = workspaceReader();
    const standalone = standaloneWorkspace();
    try {
      setWorkspaceReader("alice", true);
      const proposal = {
        itemId: "01J",
        key: "PAWS-1",
        version: 0,
        title: "Private proposal",
        brief: "Private brief",
        acceptanceCriteria: "",
        repository: "acme/web",
      };
      const initial = globalThis.fetch;
      globalThis.fetch = (async (input: URL | string) =>
        String(input).endsWith("/api/work/proposals")
          ? Response.json({ proposals: [proposal] })
          : initial(input)) as unknown as typeof fetch;
      const { root, form } = await mounted();
      await until(() => form.saved?.length === 1);
      expect(root.textContent).toContain(proposal.title);
      setWorkspaceReader("bob", true);
      globalThis.fetch = (async () =>
        Response.json({ canStart: false })) as unknown as typeof fetch;
      expect(form.saved).toBeNull();
      form.mount(root, ENGINE, "live");
      expect(root.hidden).toBe(true);
      expect(root.textContent).not.toContain(proposal.title);
      expect(root.querySelector("form")).toBeNull();
    } finally {
      setWorkspaceReader(previous, standalone);
    }
  });

  test("only the current reader handles a click on a shared proposal", async () => {
    const previous = workspaceReader();
    const standalone = standaloneWorkspace();
    try {
      setWorkspaceReader("alice", true);
      const proposal = {
        itemId: "01J",
        key: "PAWS-1",
        version: 0,
        title: "Shared proposal",
        brief: "Shared brief",
        acceptanceCriteria: "",
        repository: "acme/web",
      };
      const initial = globalThis.fetch;
      const versions: number[] = [];
      globalThis.fetch = (async (input: URL | string, init?: RequestInit) => {
        if (init?.method === "POST") {
          versions.push(JSON.parse(String(init.body)).version);
          return Response.json(proposal);
        }
        return String(input).endsWith("/api/work/proposals")
          ? Response.json({ proposals: [proposal] })
          : initial(input);
      }) as unknown as typeof fetch;
      const { root, form } = await mounted();
      await until(() => form.saved?.length === 1);
      setWorkspaceReader("bob", true);
      proposal.version = 1;
      form.mount(root, ENGINE, "live");
      await until(() => form.saved?.[0]?.version === 1);
      form.openProposal(proposal.itemId, "edit");
      root.querySelector<HTMLButtonElement>('[data-proposal-action="dismiss"]')!.click();
      await until(() => versions.length > 0);
      expect(versions).toEqual([1]);
    } finally {
      setWorkspaceReader(previous, standalone);
    }
  });

  test("work whose tracker issue got lost asks a person which one it is", async () => {
    const proposal = {
      ...{ itemId: "01J", key: "PAWS-1", version: 2, title: "Sort", brief: "Sort." },
      ...{ acceptanceCriteria: "", repository: "acme/web" },
      newIssue: { state: "lost", line: "Paws can't find the <issue> in Linear" },
    };
    const initial = globalThis.fetch;
    const sent: unknown[] = [];
    globalThis.fetch = (async (input: URL | string, init?: RequestInit) => {
      if (init?.method === "POST") {
        sent.push(JSON.parse(String(init.body)));
        return Response.json({ error: "There is no such issue." }, { status: 409 });
      }
      return String(input).endsWith("/api/work/proposals")
        ? Response.json({ proposals: [proposal] })
        : initial(input);
    }) as unknown as typeof fetch;
    const { root, form } = await mounted();
    await until(() => form.saved?.length === 1);
    // Why: Start opens the question, because only a person can answer it.
    form.openProposal("01J", "start");
    await until(() => root.querySelector("[data-lost-issue]") !== null);
    expect(root.querySelector("[data-lost-issue] p")?.textContent).toStartWith(
      "Paws can't find the <issue> in Linear. If you find it there",
    );
    const error = root.querySelector<HTMLElement>("[data-panel-error]")!;
    const click = async (action: string, text: string) => {
      error.hidden = true;
      root.querySelector<HTMLButtonElement>(`[data-proposal-action="${action}"]`)!.click();
      await until(() => !error.hidden);
      expect(error.textContent).toContain(text);
    };
    await click("name-issue", "Write the key or the address");
    expect(sent).toEqual([]);
    root.querySelector<HTMLInputElement>("[data-lost-issue-key]")!.value = " ENG-7 ";
    await click("name-issue", "There is no such issue.");
    await click("new-issue", "There is no such issue.");
    const press = { itemId: "01J", version: 2, action: "start" };
    expect(sent).toEqual([
      { ...press, lostIssue: "ENG-7" },
      { ...press, lostIssue: null },
    ]);
  });

  test("an old New work permission reply cannot reopen the panel after sign-out", async () => {
    const previous = workspaceReader();
    const standalone = standaloneWorkspace();
    const reply = Promise.withResolvers<Response>();
    const parsed = Promise.withResolvers<void>();
    try {
      setWorkspaceReader("alice", true);
      const root = document.createElement("div");
      document.body.append(root);
      const form = createNewWork(async () => {});
      globalThis.fetch = (() => reply.promise) as unknown as typeof fetch;
      form.mount(root, ENGINE, "live");
      setWorkspaceReader("");
      form.resetReader();
      reply.resolve({
        ok: true,
        json: async () => ({
          get canStart() {
            parsed.resolve();
            return true;
          },
          repositories: ["alice/private"],
        }),
      } as Response);
      await parsed.promise;
      expect(form.saved).toBeNull();
      expect(root.hidden).toBe(true);
      expect(root.querySelector("form")).toBeNull();
    } finally {
      setWorkspaceReader(previous, standalone);
    }
  });

  test("a saved proposal edits with a disconnected repository and saves without starting", async () => {
    const proposal = {
      itemId: "01J",
      key: "PAWS-1",
      version: 0,
      title: "Old title",
      brief: "Old brief",
      acceptanceCriteria: "Old criteria",
      repository: "gone/repo",
    };
    const calls: Record<string, unknown>[] = [];
    globalThis.fetch = (async (input: URL | string, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/api/work/proposals") && (!init?.method || init.method === "GET"))
        return Response.json({ proposals: [proposal] });
      if (url.endsWith("/api/work/proposals") && init?.method === "POST") {
        const body = JSON.parse(init.body as string) as Record<string, unknown>;
        calls.push(body);
        if (body["action"] === "revise")
          return Response.json({
            ...proposal,
            ...(body["fields"] as Record<string, unknown>),
            version: 1,
          });
        return Response.json(proposal);
      }
      if (url.endsWith("/api/work"))
        return Response.json({ canStart: true, repositories: ["acme/web"] });
      return Response.json({ key: "PAWS-1" }, { status: 201 });
    }) as unknown as typeof fetch;
    const { root, form } = await mounted();
    await until(() => form.saved?.length === 1);
    form.openProposal(proposal.itemId, "edit");
    const select = root.querySelector<HTMLSelectElement>('[name="repository"]')!;
    expect(select.value).toBe("gone/repo");
    expect(
      [...select.options].some(
        (option) => option.value === "gone/repo" && option.textContent?.includes("not connected"),
      ),
    ).toBe(true);
    root.querySelector<HTMLTextAreaElement>('[name="brief"]')!.value = "Changed brief";
    root.querySelector<HTMLButtonElement>("[data-new-work-save]")!.click();
    await until(() => calls.length > 0);
    await until(() => root.querySelector<HTMLInputElement>('[name="title"]')!.value === "");
    expect(calls).toEqual([
      expect.objectContaining({
        action: "revise",
        fields: expect.objectContaining({ repository: "gone/repo", brief: "Changed brief" }),
      }),
    ]);
  });

  test("schedules a saved brief, displays next occurrence and pauses without starting", async () => {
    const proposal = {
      itemId: "01J",
      key: "PAWS-1",
      version: 3,
      title: "Weekly review",
      brief: "Review widgets",
      acceptanceCriteria: null,
      repository: "acme/web",
    };
    const schedule = {
      id: "schedule-1",
      title: proposal.title,
      frequency: "weekly",
      localTime: "09:00",
      timeZone: "America/New_York",
      state: "active",
      nextOccurrence: Date.UTC(2026, 11, 23, 14),
      failureReason: null,
    };
    const writes: { url: string; body: unknown }[] = [];
    let current: typeof schedule | null = null;
    globalThis.fetch = (async (input: URL | string, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/api/work/proposals")) return Response.json({ proposals: [proposal] });
      if (url.endsWith("/api/work"))
        return Response.json({ canStart: true, repositories: ["acme/web"] });
      if (init?.method === "POST" || init?.method === "PATCH") {
        writes.push({ url, body: JSON.parse(init.body as string) });
        current = init.method === "POST" ? schedule : { ...schedule, state: "paused" };
        return Response.json(current);
      }
      return Response.json({ schedules: current ? [current] : [] });
    }) as unknown as typeof fetch;
    const { root } = await mounted();
    await until(() => root.querySelector("[data-schedule-source]") !== null);
    root.querySelector<HTMLSelectElement>("[data-schedule-frequency]")!.value = "weekly";
    root.querySelector<HTMLInputElement>("[data-schedule-zone]")!.value = "America/New_York";
    root.querySelector<HTMLButtonElement>('[data-schedule-action="create"]')!.click();
    await until(() => root.querySelector('[data-schedule-action="pause"]') !== null);
    expect(root.textContent).toContain("Next occurrence:");
    root.querySelector<HTMLButtonElement>('[data-schedule-action="pause"]')!.click();
    await until(() => root.querySelector('[data-schedule-action="resume"]') !== null);
    expect(writes).toEqual([
      {
        url: "/api/work/schedules",
        body: {
          itemId: proposal.itemId,
          version: 3,
          frequency: "weekly",
          localTime: "09:00",
          timeZone: "America/New_York",
        },
      },
      { url: "/api/work/schedules/schedule-1", body: { action: "pause" } },
    ]);
    expect(opened).toEqual([]);
  });

  test("closing an edit clears the proposal binding before the next save", async () => {
    const proposal = {
      itemId: "01J",
      key: "PAWS-1",
      version: 0,
      title: "Old title",
      brief: "Old brief",
      acceptanceCriteria: "Old criteria",
      repository: "acme/web",
    };
    const calls: Record<string, unknown>[] = [];
    globalThis.fetch = (async (input: URL | string, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/api/work/proposals") && (!init?.method || init.method === "GET"))
        return Response.json({ proposals: [proposal] });
      if (url.endsWith("/api/work/proposals") && init?.method === "POST") {
        const body = JSON.parse(init.body as string) as Record<string, unknown>;
        calls.push(body);
        return Response.json(
          {
            ...proposal,
            itemId: "01K",
            key: "PAWS-2",
            title: body["title"],
            brief: body["brief"],
            version: 0,
          },
          { status: 201 },
        );
      }
      if (url.endsWith("/api/work"))
        return Response.json({ canStart: true, repositories: ["acme/web"] });
      return Response.json({ key: "PAWS-2" }, { status: 201 });
    }) as unknown as typeof fetch;
    const { root, form } = await mounted();
    await until(() => form.saved?.length === 1);
    form.openProposal(proposal.itemId, "edit");
    expect(root.querySelector<HTMLInputElement>('[name="title"]')!.value).toBe("Old title");
    const panel = root.querySelector<HTMLElement>(".work-panel")!;
    const closed = new Event("toggle") as Event & { newState?: string };
    Object.defineProperty(closed, "newState", { value: "closed" });
    panel.dispatchEvent(closed);
    expect(root.querySelector<HTMLInputElement>('[name="title"]')!.value).toBe("");
    root.querySelector<HTMLInputElement>('[name="title"]')!.value = "Fresh work";
    root.querySelector<HTMLTextAreaElement>('[name="brief"]')!.value = "Fresh brief";
    root.querySelector<HTMLSelectElement>('[name="repository"]')!.value = "acme/web";
    root.querySelector<HTMLButtonElement>("[data-new-work-save]")!.click();
    await until(() => calls.length > 0);
    expect(calls).toEqual([expect.objectContaining({ title: "Fresh work", brief: "Fresh brief" })]);
    expect(calls[0]!["action"]).toBeUndefined();
    expect(calls[0]!["itemId"]).toBeUndefined();
  });

  test("row Start respects unsaved edits and does not start after a refused revision", async () => {
    const proposal = {
      itemId: "01J",
      key: "PAWS-1",
      version: 0,
      title: "Old title",
      brief: "Old brief",
      acceptanceCriteria: null,
      repository: "acme/web",
      proposedPriority: "low",
      proposedByName: "Ada",
    };
    const calls: Record<string, unknown>[] = [];
    let allowRevision = false;
    globalThis.fetch = (async (input: URL | string, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/api/work/proposals") && (!init?.method || init.method === "GET"))
        return Response.json({ proposals: [proposal] });
      if (url.endsWith("/api/work/proposals") && init?.method === "POST") {
        const body = JSON.parse(init.body as string) as Record<string, unknown>;
        calls.push(body);
        if (allowRevision) {
          return Response.json({
            ...proposal,
            version: 1,
            proposedPriority: "high",
          });
        }
        return Response.json(
          { error: "The work changed after you looked at it." },
          { status: 409 },
        );
      }
      if (url.endsWith("/api/work"))
        return Response.json({ canStart: true, repositories: ["acme/web"] });
      return Response.json({ key: "PAWS-1" }, { status: 201 });
    }) as unknown as typeof fetch;
    const { root, form } = await mounted();
    await until(() => form.saved?.length === 1);
    form.openProposal(proposal.itemId, "edit");
    const priority = root.querySelector<HTMLSelectElement>('[name="proposedPriority"]')!;
    expect(priority.value).toBe("low");
    priority.value = "high";
    form.openProposal(proposal.itemId, "start");
    await until(() => calls.length > 0);
    await until(() => root.querySelector<HTMLElement>("[data-panel-error]")!.hidden === false);
    expect(priority.value).toBe("high");
    expect(calls).toHaveLength(1);
    expect(opened).toEqual([]);
    expect(calls[0]).toMatchObject({
      action: "revise",
      fields: expect.objectContaining({ proposedPriority: "high" }),
    });

    allowRevision = true;
    form.openProposal(proposal.itemId, "start");
    await until(() => opened.length === 1);
    expect(calls).toHaveLength(3);
    expect(calls[1]).toMatchObject({ action: "revise", version: 0 });
    expect(calls[2]).toMatchObject({ action: "start", version: 1 });
  });

  test("template creates a clean brief", async () => {
    const template = { id: "tpl-1", name: "Widget sort", ...fields, acceptanceCriteria: null };
    const { sent, send } = stubFetch([
      json({ itemId: "01J", key: "PAWS-1", created: true }, 201),
      json({ itemId: "01K", key: "PAWS-2", created: true }, 201),
    ]);
    let optionChecks = 0;
    globalThis.fetch = (async (input: URL | string, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/api/work/proposals") && (!init?.method || init.method === "GET"))
        return Response.json({ proposals: [] });
      if (url.endsWith("/api/work/templates") && (!init?.method || init.method === "GET"))
        return Response.json({ templates: [template] });
      if (url.endsWith("/api/work") && (!init?.method || init.method === "GET")) {
        optionChecks++;
        return Response.json({
          canStart: true,
          repositories: [fields.repository],
        });
      }
      if (url.endsWith("/api/work") && init?.method === "POST") return send(url, init);
      return Response.json({}, { status: 201 });
    }) as unknown as typeof fetch;
    const { root } = await mounted();
    await until(() => root.querySelector("[data-template-item]") !== null);
    const title = root.querySelector<HTMLInputElement>('[name="title"]')!;
    const brief = root.querySelector<HTMLTextAreaElement>('[name="brief"]')!;
    const reuseButton = () =>
      root.querySelector<HTMLButtonElement>('[data-template-action="reuse"]')!;
    title.value = "Draft to replace";
    reuseButton().click();
    await until(() => title.value === fields.title && optionChecks === 2);
    reuseButton().click();
    await until(() => optionChecks === 3 && !reuseButton().disabled);
    expect(sent).toHaveLength(0);
    expect(brief.value).toBe(fields.brief);
    expect(root.querySelector<HTMLSelectElement>('[name="repository"]')!.value).toBe(
      fields.repository,
    );
    start(root);
    await until(() => opened.length === 1);
    expect(sent).toHaveLength(1);
    reuseButton().click();
    await until(() => title.value === fields.title && optionChecks === 4);
    await until(() => !reuseButton().disabled);
    expect(sent).toHaveLength(1);
    start(root);
    await until(() => opened.length === 2);
    expect(sent).toHaveLength(2);
    expect(opened).toEqual(["PAWS-1", "PAWS-2"]);
    const bodies = sent.map((entry) => JSON.parse(entry.init.body as string));
    expect(bodies.every((body) => typeof body.clientToken === "string")).toBe(true);
    expect(bodies[0].clientToken).not.toBe(bodies[1].clientToken);
    for (const body of bodies)
      expect(body).toMatchObject({
        title: fields.title,
        brief: fields.brief,
        acceptanceCriteria: null,
        repository: fields.repository,
      });
  });

  test("template edit and reuse recheck access and refresh the form choices", async () => {
    const template = { id: "tpl-1", name: "Widget sort", ...fields, repository: "acme/new" };
    let canStart = true;
    let checks = 0;
    globalThis.fetch = (async (input: URL | string, init?: RequestInit) => {
      expect(init?.method ?? "GET").toBe("GET");
      const url = String(input);
      if (url.endsWith("/api/work/proposals")) return Response.json({ proposals: [] });
      if (url.endsWith("/api/work/schedules")) return Response.json({ schedules: [] });
      if (url.endsWith("/api/work/templates")) return Response.json({ templates: [template] });
      checks++;
      return Response.json({
        canStart,
        repositories: checks === 1 ? ["acme/old"] : ["acme/new"],
      });
    }) as unknown as typeof fetch;
    const { root } = await mounted();
    await until(() => root.querySelector("[data-template-item]") !== null);
    const title = root.querySelector<HTMLInputElement>('[name="title"]')!;
    const repository = root.querySelector<HTMLSelectElement>('[name="repository"]')!;
    title.value = "My unsent draft";
    canStart = false;
    root.querySelector<HTMLButtonElement>('[data-template-action="edit"]')!.click();
    await until(() => checks === 2 && !title.disabled);
    expect(title.value).toBe("My unsent draft");
    canStart = true;
    root.querySelector<HTMLButtonElement>('[data-template-action="reuse"]')!.click();
    await until(() => checks === 3 && !title.disabled);
    expect(title.value).toBe(fields.title);
    expect(repository.value).toBe("acme/new");
    expect([...repository.options].map((option) => option.value)).toEqual(["", "acme/new"]);
    expect(opened).toEqual([]);
  });

  test("a save in flight locks the fields so late edits are not discarded", async () => {
    let finish!: (response: Response) => void;
    globalThis.fetch = (async (input: URL | string, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/api/work/proposals") && (!init?.method || init.method === "GET"))
        return Response.json({ proposals: [] });
      if (url.endsWith("/api/work/proposals") && init?.method === "POST")
        return new Promise<Response>((resolve) => (finish = resolve));
      if (url.endsWith("/api/work"))
        return Response.json({ canStart: true, repositories: ["acme/web"] });
      return Response.json({ key: "PAWS-1" }, { status: 201 });
    }) as unknown as typeof fetch;
    const { root } = await mounted();
    await until(() => root.querySelector<HTMLInputElement>('[name="title"]') !== null);
    const title = root.querySelector<HTMLInputElement>('[name="title"]')!;
    const brief = root.querySelector<HTMLTextAreaElement>('[name="brief"]')!;
    title.value = "Saved title";
    brief.value = "Saved brief";
    root.querySelector<HTMLSelectElement>('[name="repository"]')!.value = "acme/web";
    root.querySelector<HTMLButtonElement>("[data-new-work-save]")!.click();
    await until(() => title.disabled);
    expect(brief.disabled).toBe(true);
    expect(root.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled).toBe(true);
    finish(
      Response.json(
        {
          itemId: "01J",
          key: "PAWS-1",
          version: 0,
          title: "Saved title",
          brief: "Saved brief",
          acceptanceCriteria: null,
          repository: "acme/web",
        },
        { status: 201 },
      ),
    );
    await until(() => root.querySelector<HTMLInputElement>('[name="title"]')!.value === "");
    expect(root.querySelector<HTMLInputElement>('[name="title"]')!.disabled).toBe(false);
  });
});

test("new work exposes the server's queued admission separately from a refusal", async () => {
  const { send } = stubFetch([
    json({ error: "Missing repository" }, 400),
    json({ key: "PAWS-1", created: true, admission: "queued" }, 201),
  ]);
  const submit = createNewWorkSubmit(
    send,
    () => "csrf",
    () => "token",
  );
  expect(await submit(fields)).toEqual({ ok: false, error: "Missing repository" });
  expect(await submit(fields)).toEqual({ ok: true, key: "PAWS-1", admission: "queued" });
});

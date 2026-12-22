import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { unmountReactRoots } from "./react-roots";
import { NEW_WORK_PANEL, workPanelButton } from "./work-panel";
import {
  createNewWorkSubmit,
  NEW_WORK_API_PATH,
  parseNewWorkOptions,
  renderChosenFiles,
  renderNewWork,
  createNewWork,
  type NewWorkFields,
  type NewWorkSend,
} from "./new-work";

const fields: NewWorkFields = {
  title: "Sort widgets",
  brief: "Add a colour sort.",
  acceptanceCriteria: "",
  repository: "acme/widgets",
  mode: "code",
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
    expect(parseNewWorkOptions({ canStart: false, repositories: ["a/b"], modes: [] })).toBeNull();
    expect(parseNewWorkOptions(null)).toBeNull();
    expect(
      parseNewWorkOptions({ canStart: true, repositories: ["acme/widgets"], modes: ["code"] }),
    ).toEqual({ repositories: ["acme/widgets"], modes: ["code"] });
  });

  test("lists every repository with Choose later first, and escapes names", () => {
    const html = renderNewWork({
      repositories: ["acme/<b>gadgets", "acme/widgets"],
      modes: ["code", "plan"],
    });
    expect(html).toContain('<option value="" selected>Choose later</option>');
    expect(html).toContain("acme/&lt;b&gt;gadgets");
    expect(html).not.toContain("<b>gadgets");
    expect(html).toContain('<option value="code" selected>');
    expect(html).toContain("Write a plan");
  });

  test("preselects the only repository", () => {
    const html = renderNewWork({ repositories: ["acme/widgets"], modes: ["code"] });
    expect(html).toContain('<option value="">Choose later</option>');
    expect(html).toContain('<option selected value="acme/widgets">');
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
      mode: "code",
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
    const html = renderNewWork({ repositories: [], modes: ["code"] });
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
            modes: ["code"],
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

  test("chosen files show their name and size as text", () => {
    const html = renderChosenFiles([{ name: "<b>leads.csv", size: 3200 }]);
    expect(html).toContain("&lt;b&gt;leads.csv");
    expect(html).toContain("3 KB");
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
      mode: "code",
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
        return Response.json({ canStart: true, repositories: ["acme/web"], modes: ["code"] });
      return Response.json({ key: "PAWS-1" }, { status: 201 });
    }) as unknown as typeof fetch;
    const { root } = await mounted();
    await until(() => root.querySelector("[data-proposal-item]") !== null);
    root.querySelector<HTMLButtonElement>('[data-proposal-action="edit"]')!.click();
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

  test("closing an edit clears the proposal binding before the next save", async () => {
    const proposal = {
      itemId: "01J",
      key: "PAWS-1",
      version: 0,
      title: "Old title",
      brief: "Old brief",
      acceptanceCriteria: "Old criteria",
      repository: "acme/web",
      mode: "code",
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
        return Response.json({ canStart: true, repositories: ["acme/web"], modes: ["code"] });
      return Response.json({ key: "PAWS-2" }, { status: 201 });
    }) as unknown as typeof fetch;
    const { root } = await mounted();
    await until(() => root.querySelector("[data-proposal-item]") !== null);
    root.querySelector<HTMLButtonElement>('[data-proposal-action="edit"]')!.click();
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

  test("template creates a clean brief", async () => {
    const template = {
      id: "tpl-1",
      name: "Widget sort",
      title: fields.title,
      brief: fields.brief,
      acceptanceCriteria: null,
      repository: fields.repository,
      mode: fields.mode,
    };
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
          modes: ["code"],
        });
      }
      if (url.endsWith("/api/work") && init?.method === "POST") return send(url, init);
      return Response.json({}, { status: 201 });
    }) as unknown as typeof fetch;
    const { root } = await mounted();
    await until(() => root.querySelector("[data-template-item]") !== null);
    const title = root.querySelector<HTMLInputElement>('[name="title"]')!;
    title.value = "Draft to replace";
    const reuse = () =>
      root.querySelector<HTMLButtonElement>('[data-template-action="reuse"]')!.click();
    reuse();
    await until(() => title.value === fields.title && optionChecks === 2);
    reuse();
    await until(
      () =>
        optionChecks === 3 &&
        !root.querySelector<HTMLButtonElement>('[data-template-action="reuse"]')!.disabled,
    );
    expect(sent).toHaveLength(0);
    expect(title.value).toBe(fields.title);
    expect(root.querySelector<HTMLTextAreaElement>('[name="brief"]')!.value).toBe(fields.brief);
    expect(root.querySelector<HTMLSelectElement>('[name="repository"]')!.value).toBe(
      fields.repository,
    );
    expect(root.querySelector<HTMLSelectElement>('[name="mode"]')!.value).toBe(fields.mode);
    start(root);
    await until(() => opened.length === 1);
    expect(sent).toHaveLength(1);
    reuse();
    await until(() => title.value === fields.title && optionChecks === 4);
    await until(
      () => !root.querySelector<HTMLButtonElement>('[data-template-action="reuse"]')!.disabled,
    );
    expect(sent).toHaveLength(1);
    start(root);
    await until(() => opened.length === 2);
    expect(sent).toHaveLength(2);
    expect(opened).toEqual(["PAWS-1", "PAWS-2"]);
    const bodies = sent.map((entry) => JSON.parse(entry.init.body as string));
    expect(bodies.every((body) => typeof body.clientToken === "string")).toBe(true);
    expect(bodies[0].clientToken).not.toBe(bodies[1].clientToken);
    expect(bodies).toEqual([
      expect.objectContaining({
        title: fields.title,
        brief: fields.brief,
        acceptanceCriteria: null,
        repository: fields.repository,
        mode: fields.mode,
      }),
      expect.objectContaining({
        title: fields.title,
        brief: fields.brief,
        acceptanceCriteria: null,
        repository: fields.repository,
        mode: fields.mode,
      }),
    ]);
  });

  test("saves, edits and removes a template without starting work or clearing the brief", async () => {
    document.head.innerHTML = '<meta name="paws-csrf" content="csrf-tpl" />';
    const calls: {
      url: string;
      method: string;
      headers: Record<string, string>;
      body?: unknown;
    }[] = [];
    let storedTemplate = {
      id: "tpl-1",
      name: "Widget brief",
      title: "Sort widgets",
      brief: "Add a colour sort.",
      acceptanceCriteria: "Grey last.",
      repository: "acme/web",
      mode: "code",
    };
    globalThis.fetch = (async (input: URL | string, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.endsWith("/api/work/proposals") && method === "GET")
        return Response.json({ proposals: [] });
      if (url.endsWith("/api/work/templates") && method === "GET")
        return Response.json({ templates: [] });
      if (url.endsWith("/api/work") && method === "GET")
        return Response.json({ canStart: true, repositories: ["acme/web"], modes: ["code"] });
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      calls.push({ url, method, headers, ...(body === undefined ? {} : { body }) });
      if (url.endsWith("/api/work/templates") && method === "POST") {
        storedTemplate = {
          ...storedTemplate,
          ...(body as Record<string, unknown>),
          id: "tpl-1",
        } as typeof storedTemplate;
        return Response.json(storedTemplate, { status: 201 });
      }
      if (url.endsWith("/api/work/templates/tpl-1") && method === "PUT") {
        storedTemplate = {
          ...storedTemplate,
          ...(body as Record<string, unknown>),
        } as typeof storedTemplate;
        return Response.json(storedTemplate);
      }
      if (url.endsWith("/api/work/templates/tpl-1") && method === "DELETE")
        return Response.json({ ok: true });
      return Response.json({ key: "PAWS-1" }, { status: 201 });
    }) as unknown as typeof fetch;
    const { root } = await mounted();
    root.querySelector<HTMLInputElement>('[name="title"]')!.value = "Sort widgets";
    root.querySelector<HTMLTextAreaElement>('[name="brief"]')!.value = "Add a colour sort.";
    root.querySelector<HTMLTextAreaElement>('[name="acceptanceCriteria"]')!.value = "Grey last.";
    root.querySelector<HTMLSelectElement>('[name="repository"]')!.value = "acme/web";
    root.querySelector<HTMLInputElement>('[name="templateName"]')!.value = "Widget brief";
    root.querySelector<HTMLButtonElement>("[data-new-work-template]")!.click();
    await until(() => root.querySelector("[data-template-item]") !== null);
    expect(calls[0]).toMatchObject({
      url: "/api/work/templates",
      method: "POST",
      headers: { "Content-Type": "application/json", "x-paws-csrf": "csrf-tpl" },
      body: {
        name: "Widget brief",
        title: "Sort widgets",
        brief: "Add a colour sort.",
        acceptanceCriteria: "Grey last.",
        repository: "acme/web",
        mode: "code",
      },
    });
    expect(opened).toEqual([]);
    expect(root.querySelector<HTMLTextAreaElement>('[name="brief"]')!.value).toBe(
      "Add a colour sort.",
    );

    root.querySelector<HTMLButtonElement>('[data-template-action="edit"]')!.click();
    expect(root.querySelector<HTMLInputElement>('[name="templateName"]')!.value).toBe(
      "Widget brief",
    );
    root.querySelector<HTMLInputElement>('[name="templateName"]')!.value = "Renamed brief";
    root.querySelector<HTMLTextAreaElement>('[name="brief"]')!.value = "Changed template brief.";
    root.querySelector<HTMLButtonElement>("[data-new-work-template]")!.click();
    await until(() => (calls.at(-1)?.method ?? "") === "PUT");
    await until(() => root.textContent?.includes("Renamed brief") === true);
    expect(calls.at(-1)).toMatchObject({
      url: "/api/work/templates/tpl-1",
      method: "PUT",
      headers: { "Content-Type": "application/json", "x-paws-csrf": "csrf-tpl" },
      body: expect.objectContaining({ name: "Renamed brief", brief: "Changed template brief." }),
    });
    expect(root.querySelector<HTMLTextAreaElement>('[name="brief"]')!.value).toBe(
      "Changed template brief.",
    );
    expect(opened).toEqual([]);

    root.querySelector<HTMLButtonElement>('[data-template-action="remove"]')!.click();
    await until(() => root.querySelector("[data-template-item]") === null);
    expect(calls.at(-1)).toMatchObject({
      url: "/api/work/templates/tpl-1",
      method: "DELETE",
      headers: { "x-paws-csrf": "csrf-tpl" },
    });
    expect(root.querySelector<HTMLTextAreaElement>('[name="brief"]')!.value).toBe(
      "Changed template brief.",
    );
    expect(opened).toEqual([]);
    document.head.innerHTML = "";
  });

  test("a revoked template keeps the brief on failure and reuse rechecks options", async () => {
    document.head.innerHTML = '<meta name="paws-csrf" content="csrf-tpl" />';
    const template = {
      id: "tpl-2",
      name: "Old plan",
      title: "Old title",
      brief: "Old brief",
      acceptanceCriteria: null,
      repository: "gone/repo",
      mode: "plan",
    };
    let optionChecks = 0;
    let failOptions = true;
    globalThis.fetch = (async (input: URL | string, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.endsWith("/api/work/proposals") && method === "GET")
        return Response.json({ proposals: [] });
      if (url.endsWith("/api/work/templates") && method === "GET")
        return Response.json({ templates: [template] });
      if (url.endsWith("/api/work") && method === "GET") {
        optionChecks++;
        if (optionChecks > 1 && failOptions)
          return Response.json({ error: "gone" }, { status: 503 });
        return Response.json({
          canStart: true,
          repositories: ["acme/web"],
          modes: ["code", "answer"],
        });
      }
      if (url.endsWith("/api/work/templates/tpl-2") && method === "PUT")
        return Response.json(
          { error: "Paws has no such template in this workspace." },
          { status: 404 },
        );
      return Response.json({ key: "PAWS-1" }, { status: 201 });
    }) as unknown as typeof fetch;
    const { root } = await mounted();
    await until(() => root.querySelector("[data-template-item]") !== null);
    const title = root.querySelector<HTMLInputElement>('[name="title"]')!;
    const brief = root.querySelector<HTMLTextAreaElement>('[name="brief"]')!;
    title.value = "Keep this title";
    brief.value = "Keep this brief";
    root.querySelector<HTMLButtonElement>('[data-template-action="reuse"]')!.click();
    const error = root.querySelector<HTMLElement>("[data-panel-error]")!;
    await until(() => !error.hidden);
    expect(title.value).toBe("Keep this title");
    expect(brief.value).toBe("Keep this brief");
    expect(opened).toEqual([]);

    failOptions = false;
    root.querySelector<HTMLButtonElement>('[data-template-action="reuse"]')!.click();
    await until(() => title.value === template.title && optionChecks === 3);
    expect(brief.value).toBe(template.brief);
    expect(root.querySelector<HTMLSelectElement>('[name="repository"]')!.value).toBe("");
    expect(root.querySelector<HTMLSelectElement>('[name="mode"]')!.value).toBe("code");

    root.querySelector<HTMLButtonElement>('[data-template-action="edit"]')!.click();
    brief.value = "Keep edited brief";
    root.querySelector<HTMLButtonElement>("[data-new-work-template]")!.click();
    await until(() => !error.hidden);
    expect(error.textContent).toContain("Paws has no such template in this workspace.");
    expect(brief.value).toBe("Keep edited brief");
    expect(title.value).toBe(template.title);
    expect(root.querySelector("[data-template-item]")).toBeNull();
    document.head.innerHTML = "";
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
        return Response.json({ canStart: true, repositories: ["acme/web"], modes: ["code"] });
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
          mode: "code",
        },
        { status: 201 },
      ),
    );
    await until(() => root.querySelector<HTMLInputElement>('[name="title"]')!.value === "");
    expect(root.querySelector<HTMLInputElement>('[name="title"]')!.disabled).toBe(false);
  });
});

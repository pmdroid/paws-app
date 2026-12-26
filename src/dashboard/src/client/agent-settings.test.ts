import { beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { bundledAgents, sampleAgent } from "../../../../test/installed-agents-fixture";
import { waitFor } from "../../../../test/wait-for";
import type { AgentModelCatalog, AgentProfile, AgentSettings } from "../agent-settings";
import { renderAgentSettings, settingsProblems, settingsRequest } from "./agent-settings";
import { render } from "./render";
import { parseRoute, routeHref } from "./route";
import { renderSettingsPage, setSettingsAdmin } from "./settings-pages";
import { unmountReactRoots } from "./react-roots";

beforeEach(() => setSettingsAdmin(true));
const installedAgents = () => Response.json({ admin: true, agents: bundledAgents });

function settings(): AgentSettings {
  return {
    defaults: {
      implementer: { agent: "claude", model: null },
      reviewer: { agent: "codex", model: "gpt-5.4" },
    },
  };
}

function withPreset(implementer: AgentProfile, reviewer: AgentProfile): AgentSettings {
  return { ...settings(), presets: { Preset: { implementer, reviewer } } };
}

function view(data: AgentSettings | null = settings()) {
  const catalogs: AgentModelCatalog[] = [
    {
      agent: "claude",
      updatedAt: 1,
      efforts: [{ id: "high", name: "High" }],
      models: [{ id: "sonnet", name: "Sonnet", efforts: [{ id: "high", name: "High" }] }],
    },
    {
      agent: "codex",
      updatedAt: 1,
      efforts: [{ id: "medium", name: "Medium" }],
      models: [
        { id: "gpt-5.4", name: "GPT 5.4", efforts: [{ id: "high", name: "High" }] },
        {
          id: "another-model",
          name: "Another model",
          efforts: [{ id: "xhigh", name: "Extra high" }],
        },
      ],
    },
  ];
  return { data, busy: null, error: null, saved: false, catalogs };
}

describe("agent settings", () => {
  test("a member who is refused the agent settings is told who can open them", () => {
    setSettingsAdmin(false);
    const denied = renderAgentSettings({ ...view(null), denied: true });
    expect(denied).toContain("Only workspace admins can view and change agent settings.");
    expect(denied).not.toMatch(/<(form|input|select|button)/);
    expect(renderAgentSettings(view())).not.toContain("When work moves to another agent");
    expect(renderAgentSettings(view())).not.toContain("Allowed agents and models");
  });

  test("global defaults must have independent profiles", () => {
    const data = settings();
    expect(settingsProblems(data)).toEqual([]);
    data.defaults.reviewer = { ...data.defaults.implementer };
    expect(settingsProblems(data)).toEqual([
      "Implementer and reviewer must use different agents or different models",
    ]);
  });

  test("the Agents page leaves the merge choices to Settings → Merging", () => {
    const html = renderAgentSettings(view());
    expect(html).not.toContain("<h2>Merging</h2>");
    expect(html).not.toContain("merge-closeout-after-update");
  });

  test("the Agents page leaves Pull request checks to Settings → Merging", () => {
    const data = { ...settings(), merge: { ciFixAttempts: 11 } };
    const html = renderAgentSettings(view(data));
    expect(html).not.toContain("Pull request checks");
    expect(html).not.toContain("merge-ci-fix-attempts");
    expect(settingsProblems(data)).toEqual([]);
  });

  test("the Agents page leaves the Queue section and time limits to Settings → Queue and limits", () => {
    const html = renderAgentSettings(view());
    expect(html).not.toContain("<h2>Queue</h2>");
    expect(html).not.toContain("queue-start-timeout");
    expect(html).not.toContain("queue-owner-cap");
    expect(renderSettingsPage("agents")).not.toContain('id="limit-settings"');
  });

  test("workspace settings remain reachable before any status items exist", () => {
    expect(parseRoute("/workspace")).toEqual({ view: "workspace" });
    expect(routeHref({ view: "workspace" })).toBe("/workspace");
    const rendered = render({
      route: { view: "workspace" },
      phase: "loading",
      error: null,
      engineUrl: "http://localhost:8787",
    });
    expect(rendered.content).toContain('id="agent-settings"');
  });

  test("global implementer and reviewer render read-only with their API sources", () => {
    const state = view();
    Object.assign(state.data!.defaults.implementer, { model: "opus", effort: "medium" });
    state.data!.defaults.implementer.source = { variable: "FIXTURE_IMPLEMENTER_AGENT" };
    state.data!.defaults.reviewer.source = { variable: "FIXTURE_REVIEWER_AGENT" };
    const html = renderAgentSettings(state);
    expect(html).not.toContain("Project overrides");
    expect(html).not.toContain("Use global default");
    expect(html).not.toContain('id="settings-repo"');
    expect(html).not.toContain("Where model choices come from");
    expect(html).not.toContain("Test connection");
    expect(html).not.toContain("API key");
    expect(html).toContain('id="default-implementer" type="text" readonly value="Claude"');
    expect(html).toContain('id="default-implementer-model" type="text" readonly value="opus"');
    expect(html).toContain(
      'id="default-implementer-effort" type="text" readonly value="medium effort"',
    );
    expect(html).toContain('id="default-reviewer" type="text" readonly value="Codex"');
    expect(html).toContain('id="default-reviewer-model" type="text" readonly value="GPT 5.4"');
    expect(html).toContain(
      'id="default-reviewer-effort" type="text" readonly value="Agent default effort"',
    );
    expect(html).toContain("Set <code>FIXTURE_IMPLEMENTER_*</code> on the Paws host to change it.");
    expect(html).toContain("Set <code>FIXTURE_REVIEWER_*</code> on the Paws host to change it.");
    expect(html).toContain(
      "Used by every issue unless a repository&#x27;s .agents/paws.yaml chooses",
    );
    expect(html).not.toMatch(/(?:id|name)="defaults-(implementer|reviewer)-/);
    expect(html).not.toContain("Also switch runs that are waiting");
  });

  test("reviewer fallback renders read-only with the variables that set them", () => {
    const unset = renderAgentSettings(view());
    expect(unset).toContain(
      '<input id="default-reviewerFallback" type="text" readonly value="None"',
    );

    expect(unset).toContain(
      "Set <code>PAWS_DEFAULT_REVIEWER_FALLBACK_AGENT</code> on the Paws host to choose one.",
    );

    const data = settings();
    data.defaults.reviewerFallback = {
      agent: "claude",
      model: "sonnet",
      effort: "high",
      source: { variable: "PAWS_DEFAULT_REVIEWER_FALLBACK_AGENT" },
    };
    data.defaults.helper = {
      agent: "codex",
      model: "gpt-5.4",
      source: { variable: "PAWS_DEFAULT_HELPER_AGENT" },
    };
    const set = renderAgentSettings(view(data));
    expect(set).toContain(
      'id="default-reviewerFallback" type="text" readonly value="Claude · Sonnet · High effort"',
    );

    expect(set).toContain("Set by <code>PAWS_DEFAULT_REVIEWER_FALLBACK_*</code> on the Paws host.");
    expect(set).not.toContain("default-helper");
    expect(set).not.toContain('id="defaults-');
    expect(set).not.toContain("Edit reviewer fallback");
    expect(set).not.toContain("Edit helper");
  });

  test("saved effort stays in the field", () => {
    const state = view(
      withPreset(
        { agent: "claude", model: null },
        { agent: "codex", model: "gpt-5.4", effort: "high" },
      ),
    );
    const saved = renderAgentSettings(state);
    expect(saved).toContain('<option value="high" selected>High</option>');
    expect(saved).not.toContain("Test connection");
  });

  test("effort choices follow the cached selected model", () => {
    const state = view(
      withPreset({ agent: "claude", model: null }, { agent: "codex", model: "another-model" }),
    );
    const html = renderAgentSettings(state);
    const effort = html.match(/<select id="preset-0-reviewer-effort"[\s\S]*?<\/select>/)?.[0];
    expect(effort).toContain('<option value="xhigh" >Extra high</option>');
    expect(effort).not.toContain('<option value="high"');
  });

  test("missing catalogs retain saved and default model choices without a runner hint", async () => {
    await withSettingsDom(async (win) => {
      const state = view(
        withPreset({ agent: "claude", model: null }, { agent: "codex", model: "gpt-5.4" }),
      );
      win.document.body.innerHTML = renderAgentSettings({ ...state, catalogs: [] });
      const model = win.document.querySelector("#preset-0-implementer-model");
      expect(model?.querySelector("option[selected]")?.textContent).toBe("Agent default");
      expect(win.document.body.textContent).not.toContain("Sign in on a runner");
    });
  });

  test("a 1M entry is listed next to its standard model and only its selection shows the hint", () => {
    const hint = "1M context uses more of your Claude usage.";
    const withLongContext = (model: string | null) => {
      const current = view(
        withPreset({ agent: "claude", model }, { agent: "codex", model: "gpt-5.4" }),
      );
      current.catalogs[0]!.models.push(
        { id: "opus", name: "Opus 5.5", efforts: [{ id: "high", name: "High" }] },
        {
          id: "opus[1m]",
          name: "Opus 5.5 · 1M context",
          longContext: true,
          efforts: [{ id: "high", name: "High" }],
        },
      );
      return renderAgentSettings(current);
    };
    const standard = withLongContext("opus");
    expect(standard).toContain('<option value="opus" selected>Opus 5.5</option>');
    expect(standard).toContain('<option value="opus[1m]" >Opus 5.5 · 1M context</option>');
    expect(standard).not.toContain(hint);
    const long = withLongContext("opus[1m]");
    expect(long).toContain('<option value="opus[1m]" selected>Opus 5.5 · 1M context</option>');
    expect(long.split(hint)).toHaveLength(2);
    expect(long).toContain(
      'id="preset-0-implementer-model" name="preset-0-implementer-model" aria-describedby="preset-0-implementer-model-hint"',
    );
    expect(long).toMatch(
      /<label for="preset-0-implementer-model">Model<\/label><select[^]*?<\/select><small class="ds-hint" id="preset-0-implementer-model-hint">1M context uses more of your Claude usage\.<\/small>/,
    );
    expect(withLongContext(null)).not.toContain(hint);
  });

  test("persisted values escape untrusted text", () => {
    const state = view();
    state.data!.defaults.reviewer.model = '<script><img src=x onerror="alert(1)">';
    state.data!.defaults.reviewer.effort = '<bad"effort>';
    const html = renderAgentSettings(state);
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("&lt;bad&quot;effort&gt;");
  });

  test("load errors give retry and a busy form cannot be edited", () => {
    const failed = renderAgentSettings({ ...view(null), error: "" });
    expect(failed).toContain("<b>Couldn&#39;t load agent settings.</b></span>");
    expect(failed).toContain('data-settings="reload">Retry</button>');
    expect(renderAgentSettings({ ...view(null), error: "Engine unavailable" })).toContain(
      "<b>Couldn&#39;t load agent settings.</b> Engine unavailable",
    );
    expect(renderAgentSettings({ ...view(), catalogError: "x" })).toContain(
      'Couldn&#39;t load model choices.</b></span><button class="btn" type="button" data-settings="models">Retry</button>',
    );
    expect(renderAgentSettings({ ...view(), busy: "Saving agent settings…" })).toContain(
      'class="settings-agents" disabled',
    );
    const warned = renderAgentSettings({
      ...view(),
      saved: true,
      warnings: ["No active runner has codex signed in and ready to review: <box>."],
    });
    expect(warned).toContain("ready to review: &lt;box&gt;. Closeout");
  });

  test("requests use the selected engine and protect mutations with CSRF", async () => {
    const calls: { url: string; init: RequestInit | undefined }[] = [];
    const fake = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      return Response.json(settings());
    }) as typeof fetch;
    await settingsRequest("http://localhost:8787/api/status", "GET", undefined, "", fake);
    await settingsRequest("http://localhost:8787", "PUT", settings(), "csrf-token", fake);
    expect(calls.map((call) => call.url)).toEqual([
      "http://localhost:8787/api/settings/agents",
      "http://localhost:8787/api/settings/agents",
    ]);
    expect(calls[1]!.init!.headers).toMatchObject({ "x-paws-csrf": "csrf-token" });
    expect(calls[1]!.init!.method).toBe("PUT");
    const failing = (async () =>
      Response.json(
        { error: "Settings could not be saved" },
        { status: 503 },
      )) as unknown as typeof fetch;
    await expect(
      settingsRequest("http://localhost:8787", "PUT", settings(), "csrf", failing),
    ).rejects.toThrow("Settings could not be saved");
    const html = (async () =>
      new Response("<html>Bad gateway</html>", { status: 502 })) as unknown as typeof fetch;
    await expect(
      settingsRequest("http://localhost:8787", "GET", undefined, "", html),
    ).rejects.toMatchObject({ message: "Request failed (502).", fromServer: false, cause: 502 });
  });
});

async function withSettingsDom(run: (win: import("happy-dom").Window) => Promise<void>) {
  const { Window } = await import("happy-dom");
  const win = new Window();
  const globals = [
    "window",
    "document",
    "Element",
    "HTMLElement",
    "HTMLInputElement",
    "HTMLSelectElement",
    "CSS",
    "requestAnimationFrame",
  ] as const;
  const previous = new Map<string, unknown>();
  const host = globalThis as Record<string, unknown>;
  for (const key of globals) {
    previous.set(key, host[key]);
    host[key] = key === "window" ? win : (win as unknown as Record<string, unknown>)[key];
  }
  const originalFetch = globalThis.fetch;
  try {
    await run(win);
  } finally {
    await unmountReactRoots();
    globalThis.fetch = originalFetch;
    for (const [key, value] of previous) host[key] = value;
    await win.happyDOM.close();
  }
}

test("model choices share a pending load and stay fresh for one minute across remounts", async () => {
  await withSettingsDom(async (win) => {
    const { createAgentSettings } = await import("./agent-settings");
    const data = withPreset({ agent: "opencode", model: null }, settings().defaults.reviewer);
    const first = Promise.withResolvers<Response>();
    const choices = (id: string) =>
      Response.json({
        catalogs: [{ agent: "opencode", models: [{ id, name: id }], efforts: [], updatedAt: 1 }],
      });
    let requests = 0;
    globalThis.fetch = (async (url) => {
      if (!String(url).endsWith("/models")) return Response.json(data);
      requests++;
      if (requests === 1) return first.promise;
      if (requests === 2) return new Response(null, { status: 403 });
      return choices("opencode/zen-model");
    }) as typeof fetch;
    const controller = createAgentSettings(() => {});
    let root = document.createElement("div");
    const mount = (engine = "http://localhost:8787") => {
      root.remove();
      root = document.createElement("div");
      win.document.body.appendChild(root as never);
      controller.mount(root, engine);
    };
    const has = (id: string) => root.querySelector(`option[value="${id}"]`) !== null;
    try {
      mount();
      mount();
      expect(requests).toBe(1);
      first.resolve(choices("opencode-go/go-model"));
      await waitFor(() => has("opencode-go/go-model"));
      const now = Date.now();
      setSystemTime(new Date(now + 30_000));
      mount();
      expect(has("opencode-go/go-model")).toBe(true);
      expect(requests).toBe(1);

      setSystemTime(new Date(now + 61_000));
      mount();
      expect(requests).toBe(2);
      setSystemTime();
      await waitFor(() => root.querySelector('[data-settings="models"]'));
      expect(has("opencode-go/go-model")).toBe(false);
      root.querySelector<HTMLButtonElement>('[data-settings="models"]')!.click();
      await waitFor(() => has("opencode/zen-model"));
      expect(requests).toBe(3);
      mount("http://localhost:8788");
      expect(requests).toBe(4);
      expect(has("opencode/zen-model")).toBe(false);
    } finally {
      setSystemTime();
      controller.mount(root, null);
    }
  });
});

test("preset rows render both roles, add, remove, save and show errors on the row", async () => {
  await withSettingsDom(async (win) => {
    const { createAgentSettings } = await import("./agent-settings");
    const data = {
      ...settings(),
      grok: { path: "/opt/grok", allowApiKey: true },
      opencode: { path: null },
      retiredSections: ["project_memory"],
      presets: {
        Opus: {
          implementer: { agent: "claude" as const, model: "sonnet", effort: "high" },
          reviewer: { agent: "codex" as const, model: "gpt-5.4" },
        },
      },
    };
    let body: AgentSettings | undefined;
    let error: string | undefined;
    const methods: string[] = [];
    globalThis.fetch = (async (url, init) => {
      methods.push(init?.method ?? "GET");
      if (String(url).endsWith("/api/agents")) return installedAgents();
      if (String(url).includes("/models")) return Response.json({ catalogs: view().catalogs });
      if (init?.method === "PUT") {
        body = JSON.parse(String(init.body));
        return error
          ? Response.json({ error }, { status: 400 })
          : Response.json({ ...body, defaults: { ...data.defaults, ...body?.defaults } });
      }
      return Response.json(data);
    }) as typeof fetch;
    const settle = () => new Promise((resolve) => setTimeout(resolve, 10));
    win.document.body.innerHTML = '<div id="page-chrome"></div>';
    const bar = () => document.querySelector("#agent-feedback");
    const root = win.document.createElement("div") as unknown as HTMLElement;
    win.document.body.appendChild(root as never);
    createAgentSettings(() => {}).mount(root, "http://localhost:8787");
    await settle();
    expect(root.querySelector('[name="failoverContext"]')).toBeNull();
    expect(root.querySelector<HTMLInputElement>("#preset-0-name")?.value).toBe("Opus");
    expect(root.querySelector('[data-preset-row="0"] h3')?.textContent).toBe("Opus");
    expect(root.querySelector('[data-preset-row="0"]')?.textContent).toContain(
      "Implementer: Claude · Sonnet · High effort",
    );
    const opened = () => [...root.querySelectorAll("details[open]")].map((details) => details.id);
    expect(opened()).toEqual([]);
    expect(root.textContent).not.toContain("Agent commands");
    expect(root.textContent).not.toContain("project_memory");
    expect(root.querySelector('[name="grok-path"], [name="opencode-path"]')).toBeNull();
    expect(root.querySelector("#preset-0-implementer-effort")?.innerHTML).toContain("high");
    expect(root.querySelector<HTMLSelectElement>("#preset-0-reviewer-model")?.value).toBe(
      "gpt-5.4",
    );
    expect(root.querySelector("#preset-0-implementer-fast")).toBeNull();
    const click = (action: string) =>
      (root.querySelector(`[data-settings="${action}"]`) as HTMLElement).click();
    click("add-preset");
    expect(opened()).toEqual(["preset-1-editor"]);
    const input = root.querySelector<HTMLInputElement>("#preset-1-name")!;
    input.value = "Codex";
    input.dispatchEvent(new win.Event("input", { bubbles: true }) as never);
    const submit = () =>
      root
        .querySelector("form")!
        .dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true }) as never);
    submit();
    await settle();
    expect(bar()?.querySelector('[role="status"]')?.textContent).toBe(
      "Agent settings saved. New work will use these profiles.",
    );
    expect(body).not.toHaveProperty("failoverContext");
    expect(body?.presets).toEqual({
      Opus: data.presets.Opus,
      Codex: { implementer: data.defaults.implementer, reviewer: data.defaults.reviewer },
    });
    expect(body).not.toHaveProperty("projects");
    expect(body).not.toHaveProperty("grok");
    expect(body).not.toHaveProperty("opencode");
    expect(body).not.toHaveProperty("retiredSections");
    click("remove-preset");
    expect(root.querySelector<HTMLInputElement>("#preset-0-name")?.value).toBe("Codex");
    expect(opened()).toEqual([]);
    const agent = root.querySelector<HTMLSelectElement>("#preset-0-reviewer-agent")!;
    agent.value = "claude";
    agent.dispatchEvent(new win.Event("change", { bubbles: true }) as never);
    const alert = root.querySelector('[data-preset-row="0"] [role="alert"]');
    expect(alert?.textContent).toBe(
      "Choose a different reviewer agent or model for independent review.",
    );
    expect(alert?.previousElementSibling?.querySelector("#preset-0-reviewer-agent")).not.toBeNull();
    expect(opened()).toContain("preset-0-editor");
    const requests = methods.length;
    submit();
    expect(methods).toHaveLength(requests);
    expect(bar()?.querySelector('[role="alert"]')?.textContent).toBe(
      "Agent settings were not saved. Fix the marked preset.",
    );
    expect(document.activeElement).toBe(root.querySelector("#preset-0-error"));
    const back = root.querySelector<HTMLSelectElement>("#preset-0-reviewer-agent")!;
    back.value = "codex";
    back.dispatchEvent(new win.Event("change", { bubbles: true }) as never);
    const name = root.querySelector<HTMLInputElement>("#preset-0-name")!;
    name.value = "opus";
    name.dispatchEvent(new win.Event("input", { bubbles: true }) as never);
    error = "Duplicate preset: opus";
    submit();
    await settle();
    expect(root.querySelector('[data-preset-row="0"] [role="alert"]')?.textContent).toBe(error);
    expect(root.querySelector("#preset-0-name")?.getAttribute("aria-invalid")).toBe("true");
    error = JSON.stringify([{ path: ["presets", "opus"], message: "Invalid key in record" }]);
    submit();
    await settle();
    expect(root.querySelector('[data-preset-row="0"] [role="alert"]')?.textContent).toBe(
      "Use 1 to 40 letters, digits, spaces, dots, underscores or hyphens.",
    );
    expect(bar()?.textContent).toBe("Agent settings were not saved. Fix the marked preset.");
    expect(methods).not.toContain("DELETE");
  });
});

test("a rejected save keeps the draft and shows the server's error in the save bar", async () => {
  await withSettingsDom(async (win) => {
    const { createAgentSettings } = await import("./agent-settings");
    const data = withPreset(
      { agent: "claude", model: "sonnet" },
      { agent: "codex", model: "gpt-5.4" },
    );
    const refusal = "No runner offers codex another-model for the reviewer.";
    let loads = 0;
    let saves = 0;
    globalThis.fetch = (async (url, init) => {
      if (String(url).endsWith("/api/agents")) return installedAgents();
      if (String(url).endsWith("/models")) return Response.json({ catalogs: view().catalogs });
      if (init?.method !== "PUT") {
        loads++;
        return Response.json(data);
      }
      saves++;
      expect(JSON.parse(String(init.body)).presets.Preset.reviewer).toEqual({
        agent: "codex",
        model: "another-model",
      });
      return Response.json({ error: refusal }, { status: 400 });
    }) as typeof fetch;
    win.document.body.innerHTML = '<div id="page-chrome"></div>';
    const root = win.document.createElement("div") as unknown as HTMLElement;
    win.document.body.appendChild(root as never);
    let completed = Promise.withResolvers<void>();
    const controller = createAgentSettings(() => completed.resolve());
    const field = () => root.querySelector<HTMLSelectElement>("#preset-0-reviewer-model")!;
    try {
      controller.mount(root, "http://localhost:8787");
      await completed.promise;
      field().value = "another-model";
      field().dispatchEvent(new win.Event("change", { bubbles: true }) as never);
      completed = Promise.withResolvers<void>();
      root
        .querySelector("form")!
        .dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true }) as never);
      await completed.promise;

      expect(loads).toBe(1);
      expect(saves).toBe(1);
      expect(field().value).toBe("another-model");
      expect(document.querySelector('#agent-feedback [role="alert"]')?.textContent).toBe(refusal);
    } finally {
      controller.mount(root, null);
    }
  });
});

test("a save never sends the environment's reviewer fallback or helper", async () => {
  await withSettingsDom(async (win) => {
    const { createAgentSettings } = await import("./agent-settings");
    const data = settings();
    data.defaults.reviewerFallback = {
      agent: "claude",
      model: "sonnet",
      source: { variable: "PAWS_DEFAULT_REVIEWER_FALLBACK_AGENT" },
    };
    data.defaults.helper = {
      agent: "codex",
      model: "gpt-5.4",
      source: { variable: "PAWS_DEFAULT_HELPER_AGENT" },
    };
    let submitted: Record<string, unknown> | undefined;
    globalThis.fetch = (async (url, init) => {
      if (String(url).endsWith("/api/agents")) return installedAgents();
      if (String(url).endsWith("/models")) return Response.json({ catalogs: view().catalogs });
      if (init?.method !== "PUT") return Response.json(data);
      submitted = JSON.parse(String(init.body)) as Record<string, unknown>;
      return Response.json({ ...data, ...submitted, defaults: data.defaults });
    }) as typeof fetch;
    const root = win.document.createElement("div") as unknown as HTMLElement;
    win.document.body.appendChild(root as never);
    let completed = Promise.withResolvers<void>();
    let saves = 0;
    const controller = createAgentSettings(
      () => completed.resolve(),
      () => saves++,
    );
    try {
      controller.mount(root, "http://localhost:8787");
      await completed.promise;
      expect(root.querySelector("#default-helper")).toBeNull();
      completed = Promise.withResolvers<void>();
      root
        .querySelector("form")!
        .dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true }) as never);
      await completed.promise;
      expect(submitted?.defaults).toEqual({});
      expect(submitted).not.toHaveProperty("applyToWaiting");
      expect(saves).toBe(1);
      expect(root.querySelector<HTMLInputElement>("#default-reviewerFallback")?.value).toContain(
        "Claude · Sonnet",
      );
    } finally {
      controller.mount(root, null);
    }
  });
});

test("an environment-set reviewer model shows as text with its variable while preset effort stays editable", () => {
  const data: AgentSettings = {
    ...settings(),
    presets: {
      Opus: {
        implementer: { agent: "claude", model: "sonnet", effort: "high" },
        reviewer: { agent: "codex", model: "gpt-5.4" },
      },
    },
  };
  data.defaults.reviewer.sources = {
    model: { source: "environment", variable: "PAWS_DEFAULT_REVIEWER_MODEL" },
  };
  const html = renderAgentSettings(view(data));
  expect(html).toContain('id="default-reviewer-model" type="text" readonly value="GPT 5.4"');
  expect(html).toContain(
    'Set by <code data-env-source="model">PAWS_DEFAULT_REVIEWER_MODEL</code> on the Paws host.',
  );
  expect(html.match(/data-env-source=/g)).toHaveLength(1);
  expect(html).not.toMatch(/(?:id|name)="defaults-(implementer|reviewer)-/);
  expect(html).toMatch(/<select id="preset-0-implementer-effort"/);
});

test("a 409 on save shows the API's message and reloads the settings", async () => {
  await withSettingsDom(async (win) => {
    const { createAgentSettings } = await import("./agent-settings");
    const message = "Set by PAWS_DEFAULT_REVIEWER_MODEL. Change it in the service environment.";
    let data: AgentSettings = settings();
    const methods: string[] = [];
    globalThis.fetch = (async (url, init) => {
      if (String(url).endsWith("/api/agents")) return installedAgents();
      if (String(url).endsWith("/models")) return Response.json({ catalogs: view().catalogs });
      methods.push(init?.method ?? "GET");
      if (init?.method !== "PUT") return Response.json(data);
      data = settings();
      data.defaults.reviewer.sources = {
        model: { source: "environment", variable: "PAWS_DEFAULT_REVIEWER_MODEL" },
      };
      return Response.json({ error: message }, { status: 409 });
    }) as typeof fetch;
    win.document.body.innerHTML = '<div id="page-chrome"></div>';
    const root = win.document.createElement("div") as unknown as HTMLElement;
    win.document.body.appendChild(root as never);
    let completed = Promise.withResolvers<void>();
    const controller = createAgentSettings(() => completed.resolve());
    try {
      controller.mount(root, "http://localhost:8787");
      await completed.promise;
      completed = Promise.withResolvers<void>();
      root
        .querySelector("form")!
        .dispatchEvent(new win.Event("submit", { bubbles: true }) as never);
      await completed.promise;
      expect(methods).toEqual(["GET", "PUT", "GET"]);
      expect(document.querySelector('#agent-feedback [role="alert"]')?.textContent).toBe(message);
      expect(root.querySelector('[data-env-source="model"]')?.textContent).toContain(
        "PAWS_DEFAULT_REVIEWER_MODEL",
      );
    } finally {
      controller.mount(root, null);
    }
  });
});

test("Discard reloads the saved presets, drops typed edits and leaves no bar on the next page", async () => {
  await withSettingsDom(async (win) => {
    const { createAgentSettings } = await import("./agent-settings");
    const { dropStaleSaveBar } = await import("./settings-save-bar");
    const data = withPreset({ agent: "claude", model: null }, { agent: "codex", model: "gpt-5.4" });
    globalThis.fetch = (async (url) =>
      Response.json(
        String(url).endsWith("/models") ? { catalogs: view().catalogs } : data,
      )) as typeof fetch;
    win.document.body.innerHTML = '<div id="page-chrome"></div>';
    const root = win.document.createElement("div") as unknown as HTMLElement;
    win.document.body.appendChild(root as never);
    let completed = Promise.withResolvers<void>();
    const controller = createAgentSettings(() => completed.resolve());
    const name = () => root.querySelector<HTMLInputElement>("#preset-0-name")!;
    const reset = () =>
      root
        .querySelector("form")!
        .dispatchEvent(new win.Event("reset", { bubbles: true, cancelable: true }) as never);
    try {
      controller.mount(root, "http://localhost:8787");
      await completed.promise;
      expect(document.querySelector("#agent-save")?.getAttribute("form")).toBe(
        "agent-settings-form",
      );
      name().value = "Typed";
      name().dispatchEvent(new win.Event("input", { bubbles: true }) as never);
      root.querySelector<HTMLButtonElement>("#add-preset")!.click();
      expect(name().value).toBe("Typed");
      expect(root.querySelectorAll("[data-preset-row]")).toHaveLength(2);
      completed = Promise.withResolvers<void>();
      reset();
      await completed.promise;
      expect(name().value).toBe("Preset");
      expect(root.querySelectorAll("[data-preset-row]")).toHaveLength(1);

      completed = Promise.withResolvers<void>();
      reset();
      root.remove();
      dropStaleSaveBar();
      await completed.promise;
      expect(document.querySelector("#agent-save")).toBeNull();
    } finally {
      controller.mount(root, null);
    }
  });
});

test("background helpers are admin-only and reloading a conflict clears the replacement key", async () => {
  setSettingsAdmin(false);
  expect(renderSettingsPage("agents")).not.toContain("helper-settings");
  setSettingsAdmin(true);
  expect(renderSettingsPage("agents")).toContain("helper-settings");
  await withSettingsDom(async () => {
    const { mountHelpers } = await import("./helper-settings");
    const root = document.createElement("div");
    document.body.append(root);
    const saved = {
      revision: 1,
      enabled: true,
      configured: false,
      status: "no-key",
      model: "test",
      provider: "openai",
      limit: 3000,
      used: 12,
    };
    const calls: unknown[] = [];
    globalThis.fetch = (async (_url, init) => {
      if (init?.method === "PUT") {
        calls.push(JSON.parse(String(init.body)));
        if (calls.length === 2) {
          saved.model = "another-admin";
          return Response.json({ error: "conflict" }, { status: 409 });
        }
        Object.assign(saved, { revision: 2, configured: true, status: "ready" });
      }
      return Response.json(saved);
    }) as typeof fetch;
    mountHelpers(root, "http://localhost:8787");
    const submit = async (token: string) => {
      const field = await waitFor(() => root.querySelector<HTMLInputElement>("input#helper-key"));
      field!.value = token;
      root.querySelector<HTMLButtonElement>("button[type=submit]")!.click();
      expect(field!.value).toBe("");
    };
    await submit("fake-token");
    await waitFor(() => root.querySelector('[data-action="replace"]'));
    expect(calls[0]).toMatchObject({ revision: 1, key: "fake-token", limit: 3000 });
    expect(root.innerHTML).not.toContain("fake-token");
    root.querySelector<HTMLButtonElement>('[data-action="replace"]')!.click();
    await submit("second-token");
    await waitFor(() => root.textContent?.includes("Another admin"));
    expect(root.querySelector<HTMLInputElement>("#helper-model")?.value).toBe("another-admin");
    expect(root.querySelector("input#helper-key")).toBeNull();
  });
});
const choices = [
  { id: "sample-agent", label: "Sample agent", version: "1.0.0" },
  { id: "second-agent", label: "Second agent", version: "2.1.0" },
];

test("workspace settings use installed agents and preserve missing names", () => {
  const renderChoice = (
    agents: typeof choices,
    agent: string | null,
    reason: string | null = null,
  ) =>
    renderAgentSettings(
      view({
        ...settings(),
        workspaceChoice: {
          agents,
          selected: agent ? { agent, model: null } : null,
          revision: "one",
          reason,
        },
      }),
    );
  const invalid = renderChoice(
    [],
    "sample-agent",
    "The installed plugin cannot launch <sample-agent> with its current configuration",
  );
  expect(invalid).toContain("sample-agent (unavailable)");
  expect(invalid).toContain("cannot launch &lt;sample-agent&gt;");
  expect(invalid).not.toContain("Add a coding agent");
  const none = renderChoice([], null);
  expect(none).toContain("Add a coding agent");
  expect(none).toContain("/workspace/plugins");
  expect(none).not.toContain("PAWS_DEFAULT_IMPLEMENTER");
  expect(none).not.toContain("Claude");
  expect(renderChoice([choices[0]!], "sample-agent")).toContain('value="sample-agent" selected');
  const multiple = renderChoice(choices, null);
  expect(multiple).toContain("Choose a coding agent");
  expect(multiple).not.toContain('value="sample-agent" selected');
  expect(multiple).toContain("Second agent");
  const removed = renderChoice(choices, "retired");
  expect(removed).toContain("retired (not installed)");
  expect(removed).not.toContain('value="retired"');
  expect(renderChoice([], "retired")).toContain("retired (not installed)");
  expect(renderChoice([{ ...choices[0]!, label: "<img>" }], null)).toContain("&lt;img&gt;");
});

test("a later visit offers an added agent as implementer and keeps unsaved changes", async () => {
  await withSettingsDom(async (win) => {
    const { createAgentSettings } = await import("./agent-settings");
    const data = withPreset({ agent: "claude", model: null }, { agent: "codex", model: null });
    let agents: { id: string; label: string; version: string }[] = [];
    globalThis.fetch = (async (url) => {
      if (String(url).endsWith("/api/agents"))
        return agents.length ? installedAgents() : Response.json({ admin: true, agents: [] });
      return Response.json(
        String(url).endsWith("/models")
          ? { catalogs: [] }
          : { ...data, workspaceChoice: { agents, selected: null, revision: "one", reason: null } },
      );
    }) as typeof fetch;
    const controller = createAgentSettings(() => {});
    const visit = () => {
      win.document.body.innerHTML = '<div id="settings"></div>';
      const root = document.querySelector<HTMLElement>("#settings")!;
      controller.mount(root, "http://localhost:8787");
      return root;
    };
    const first = visit();
    await waitFor(() => first.textContent?.includes("New work waits until"));
    first.querySelector<HTMLInputElement>('[name="preset-0-name"]')!.value = "Unsaved name";
    first.dispatchEvent(new win.Event("change") as unknown as Event);
    agents = [{ id: "sample-agent", label: "Sample agent", version: "1.0.0" }];
    const second = visit();
    await waitFor(() => second.querySelector("#workspace-implementer"));
    expect(second.querySelector("#workspace-implementer")?.textContent).toContain("Sample agent");
    expect(second.querySelector<HTMLInputElement>('[name="preset-0-name"]')?.value).toBe(
      "Unsaved name",
    );
    controller.mount(document.querySelector<HTMLElement>("#settings")!, null);
  });
});

test("a later visit never lets an older choice overwrite a newer saved implementer", async () => {
  for (const [picks, sent] of [
    [["codex", "claude"], []],
    [["codex"], [{ agent: "codex", revision: "one" }]],
  ] as const) {
    await withSettingsDom(async (win) => {
      const { createAgentSettings } = await import("./agent-settings");
      const data = withPreset({ agent: "claude", model: null }, { agent: "codex", model: null });
      const agents = ["claude", "codex", "sample-agent"].map((id) => ({
        id,
        label: id,
        version: "1.0.0",
      }));
      const selected = (agent: string) => ({ agent, model: null });
      let choice = { agents: agents.slice(0, 2), selected: selected("claude"), revision: "one" };
      const saves: unknown[] = [];
      let saved = false;
      globalThis.fetch = (async (url, init) => {
        if (String(url).endsWith("/api/agents"))
          return choice.revision === "two"
            ? installedAgents()
            : Response.json({ admin: true, agents: [] });
        if (String(url).endsWith("/models")) return Response.json({ catalogs: [] });
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        if (body.workspaceChoice) {
          saves.push(body.workspaceChoice);
          if (body.workspaceChoice.revision !== choice.revision)
            return new Response(null, { status: 409 });
        }
        return Response.json({ ...data, workspaceChoice: { ...choice, reason: null } });
      }) as typeof fetch;
      const controller = createAgentSettings(() => (saved = true));
      const visit = () => {
        win.document.body.innerHTML = '<div id="settings"></div>';
        const root = document.querySelector<HTMLElement>("#settings")!;
        controller.mount(root, "http://localhost:8787");
        return root;
      };
      const select = (root: HTMLElement) =>
        root.querySelector<HTMLSelectElement>("#workspace-implementer");
      const first = visit();
      await waitFor(() => select(first));
      for (const pick of picks) {
        select(first)!.value = pick;
        select(first)!.dispatchEvent(
          new win.Event("change", { bubbles: true }) as unknown as Event,
        );
      }
      choice = { agents, selected: selected("sample-agent"), revision: "two" };
      const second = visit();
      await waitFor(() => select(second)?.options.length === 3);
      choice = { ...choice, agents: agents.slice(1), revision: "three" };
      const third = visit();
      await waitFor(() => select(third)?.options.length === 2);
      expect(select(third)?.value).toBe(picks.length === 1 ? "codex" : "sample-agent");
      third
        .querySelector("form")!
        .dispatchEvent(
          new win.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event,
        );
      await waitFor(() => saved || third.textContent?.includes("Check the current choice"));
      await waitFor(() => select(third)?.value === "sample-agent");
      expect(saves).toEqual([...sent]);
      controller.mount(document.querySelector<HTMLElement>("#settings")!, null);
    });
  }
});

test("an unreadable agent list is named, and a later visit reads it again", async () => {
  await withSettingsDom(async (win) => {
    const { createAgentSettings } = await import("./agent-settings");
    const data = withPreset({ agent: "claude", model: null }, { agent: "codex", model: null });
    let readable = false;
    globalThis.fetch = (async (url) => {
      if (String(url).endsWith("/api/agents"))
        return readable ? installedAgents() : new Response(null, { status: 500 });
      return Response.json(String(url).endsWith("/models") ? { catalogs: [] } : data);
    }) as typeof fetch;
    const controller = createAgentSettings(() => {});
    const visit = () => {
      win.document.body.innerHTML = '<div id="settings"></div>';
      const root = document.querySelector<HTMLElement>("#settings")!;
      controller.mount(root, "http://localhost:8787");
      return () =>
        [...root.querySelectorAll("#preset-0-implementer-agent option")].map((o) => o.textContent);
    };
    const failed = visit();
    await waitFor(() => document.body.textContent?.includes("agents could not be loaded"));
    expect(failed()).toEqual(["Claude"]);
    readable = true;
    const loaded = visit();
    await waitFor(() => loaded().length === 3);
    expect(document.body.textContent).not.toContain("agents could not be loaded");
    controller.mount(document.querySelector<HTMLElement>("#settings")!, null);
  });
});

test("presets offer only installed agents and keep a removed one under its name", () => {
  const data = withPreset({ agent: "claude", model: "sonnet" }, { agent: "codex", model: null });
  const page = (agents: typeof bundledAgents | null) =>
    renderAgentSettings({ ...view(data), agents });
  const offered = (html: string) =>
    html
      .match(/<select id="preset-0-implementer-agent"[^]*?<\/select>/)![0]
      .match(/<option[^]*?<\/option>/g);
  const claude = '<option value="claude" selected>Claude</option>';
  const codex = '<option value="codex">Codex</option>';
  const opencode = '<option value="opencode">OpenCode</option>';
  expect(offered(page(bundledAgents))).toEqual([claude, codex, opencode]);
  const missing = '<option value="claude" selected>Claude (not installed)</option>';
  const one = page([bundledAgents[1]!, sampleAgent]);
  expect(offered(one)).toEqual([missing, codex]);
  expect(one).toContain("Implementer: Claude (not installed) · Sonnet");
  expect(one).not.toContain("Add a coding agent");
  const none = page([]);
  expect(offered(none)).toEqual([missing]);
  expect(none).toContain("/workspace/plugins");
  expect(none).toContain("Add a coding agent");
  expect(offered(page(null))).toEqual([claude]);
  expect(page(null)).not.toContain("not installed");
});

test("saving a workspace choice uses its revision and refreshes stale choices before retry", async () => {
  await withSettingsDom(async (win) => {
    const { createAgentSettings } = await import("./agent-settings");
    const data: AgentSettings = {
      ...settings(),
      workspaceChoice: {
        agents: choices,
        selected: { agent: "sample-agent", model: null },
        revision: "one",
        reason: null,
      },
    };
    const writes: unknown[] = [];
    globalThis.fetch = (async (url, init) => {
      if (String(url).endsWith("/api/agents")) return installedAgents();
      if (String(url).endsWith("/models")) return Response.json({ catalogs: [] });
      if (init?.method !== "PUT") return Response.json(data);
      const choice = data.workspaceChoice!;
      writes.push(JSON.parse(String(init.body)));
      if (writes.length === 1) {
        choice.revision = "two";
        choice.selected = { agent: "second-agent", model: null };
        return Response.json({ error: "Changed" }, { status: 409 });
      }
      if (writes.length === 2) {
        choice.revision = "three";
        choice.selected = { agent: "sample-agent", model: null };
        return Response.json({ ok: true });
      }
      return Response.json({ error: "Forbidden" }, { status: 403 });
    }) as typeof fetch;
    win.document.body.innerHTML =
      '<div class="ws-layout settings-body"><div id="workspace-save"></div><div id="settings"></div><div data-ws-summary></div></div>';
    const controller = createAgentSettings(() => {});
    const root = document.querySelector<HTMLElement>("#settings")!;
    const select = () => root.querySelector<HTMLSelectElement>("#workspace-implementer")!;
    const save = async (agent: string) => {
      select().value = agent;
      select().dispatchEvent(new win.Event("change", { bubbles: true }) as unknown as Event);
      await waitFor(
        () => document.querySelector<HTMLButtonElement>("#agent-save")?.disabled === false,
      );
      root
        .querySelector("form")!
        .dispatchEvent(
          new win.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event,
        );
    };
    try {
      controller.mount(root, "http://localhost:8787");
      await waitFor(() => select());
      expect(select().value).toBe("sample-agent");
      await save("second-agent");
      await waitFor(() =>
        document
          .querySelector("#agent-feedback")
          ?.textContent?.includes("Check the current choice"),
      );
      expect(select().value).toBe("second-agent");
      expect(document.querySelector("[data-ws-summary]")?.textContent).toContain("Second agent");
      await save("sample-agent");
      await waitFor(() =>
        document.querySelector("#agent-feedback")?.textContent?.includes("Agent settings saved"),
      );
      expect(writes).toEqual([
        { workspaceChoice: { agent: "second-agent", revision: "one" } },
        { workspaceChoice: { agent: "sample-agent", revision: "two" } },
      ]);
      expect(select().value).toBe("sample-agent");
      await save("second-agent");
      await waitFor(() => root.textContent?.includes("Only workspace admins"));
      expect(root.querySelector("form")).toBeNull();
    } finally {
      controller.mount(root, null);
    }
  });
});

test.each([false, true])(
  "a separate preset retry respects the latest workspace choice (another admin changed it: %s)",
  async (changed) => {
    await withSettingsDom(async (win) => {
      const { createAgentSettings } = await import("./agent-settings");
      const data: AgentSettings = {
        ...withPreset(settings().defaults.implementer, settings().defaults.reviewer),
        workspaceChoice: { agents: choices, selected: null, revision: "before", reason: null },
      };
      const writes: unknown[] = [];
      globalThis.fetch = (async (url, init) => {
        if (String(url).endsWith("/api/agents")) return installedAgents();
        if (String(url).endsWith("/models")) return Response.json({ catalogs: view().catalogs });
        if (init?.method !== "PUT") return Response.json(data);
        const body = JSON.parse(String(init.body));
        writes.push(body);
        if (body.workspaceChoice) {
          data.workspaceChoice = {
            ...data.workspaceChoice!,
            selected: { agent: body.workspaceChoice.agent, model: null },
            revision: "after",
          };
          return Response.json({ ok: true });
        }
        if (writes.length === 2) return Response.json({ error: "Try again" }, { status: 503 });
        const workspaceChoice = changed
          ? {
              ...data.workspaceChoice!,
              selected: { agent: "sample-agent", model: null },
              revision: "newer",
            }
          : undefined;
        return Response.json({ defaults: data.defaults, presets: body.presets, workspaceChoice });
      }) as typeof fetch;
      win.document.body.innerHTML = '<div id="page-chrome"></div><div id="settings"></div>';
      const root = document.querySelector<HTMLElement>("#settings")!;
      const settingsPage = createAgentSettings(() => {});
      const choose = () => root.querySelector<HTMLSelectElement>("#workspace-implementer")!;
      const save = () =>
        root
          .querySelector("form")!
          .dispatchEvent(
            new win.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event,
          );
      try {
        settingsPage.mount(root, "http://localhost:8787");
        await waitFor(() => choose());
        root.querySelector<HTMLButtonElement>("#preset-0-remove")!.click();
        choose().value = "second-agent";
        choose().dispatchEvent(new win.Event("change", { bubbles: true }) as unknown as Event);
        save();
        await waitFor(() =>
          document.querySelector("#agent-feedback")?.textContent?.includes("Implementer saved."),
        );
        expect(choose().value).toBe("second-agent");
        save();
        await waitFor(() =>
          document.querySelector("#agent-feedback")?.textContent?.includes("Agent settings saved"),
        );
        expect(choose().value).toBe(changed ? "sample-agent" : "second-agent");
        expect(writes).toEqual([
          { workspaceChoice: { agent: "second-agent", revision: "before" } },
          { defaults: {}, presets: {} },
          { defaults: {}, presets: {} },
        ]);
      } finally {
        settingsPage.mount(root, null);
      }
    });
  },
);

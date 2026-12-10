import { beforeEach, describe, expect, test } from "bun:test";
import type { AgentModelCatalog, AgentSettings } from "../agent-settings";
import { renderAgentSettings, settingsProblems, settingsRequest } from "./agent-settings";
import { render } from "./render";
import { parseRoute, routeHref } from "./route";
import { renderSettingsPage, setSettingsAdmin } from "./settings-pages";
import { unmountReactRoots } from "./react-roots";

beforeEach(() => setSettingsAdmin(true));

function settings(): AgentSettings {
  return {
    defaults: {
      implementer: { agent: "claude", model: null },
      reviewer: { agent: "codex", model: "gpt-5.4" },
    },
  };
}

function view(data: AgentSettings | null = settings()) {
  const catalogs: AgentModelCatalog[] = [
    {
      agent: "claude",
      updatedAt: 1,
      efforts: [{ id: "high", name: "High" }],
      models: [
        { id: "sonnet", name: "Sonnet", fast: true, efforts: [{ id: "high", name: "High" }] },
      ],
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
  test("members see the saved choice as read-only text", () => {
    setSettingsAdmin(false);
    const html = renderAgentSettings({ ...view(null), memberContext: "full" });
    expect(html).toContain("Full conversation");
    expect(html).toContain("Allowed agents and models");
    expect(html).toContain("Workspace admins can view and edit this policy.");
    expect(html).not.toMatch(/<(form|input|button|select)\b/);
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
    expect(renderSettingsPage("agents")).not.toContain('id="time-limit-settings"');
    expect(renderSettingsPage("agents")).not.toContain('id="queue-settings"');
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
    expect(html).toContain('class="settings-roles"');
    expect(html).not.toContain("Where model choices come from");
    expect(html).not.toContain("Test connection");
    expect(html).not.toContain("API key");
    expect(html).toContain("claude · opus · medium");
    expect(html).toContain("codex · gpt-5.4 · Agent default effort");
    expect(html).toContain("Set by <code>FIXTURE_IMPLEMENTER_*</code> on the Paws host.");
    expect(html).toContain("Set by <code>FIXTURE_REVIEWER_*</code> on the Paws host.");
    expect(html).toContain("A repository's <code>.agents/paws.yaml</code> can override it.");
    expect(html).not.toMatch(/(?:id|name)="defaults-(implementer|reviewer)-/);
    expect(html).not.toContain("Also switch runs that are waiting");
  });

  test("saved effort stays in the field", () => {
    const state = view();
    state.data!.defaults.helper = { agent: "codex", model: "gpt-5.4", effort: "high" };
    const saved = renderAgentSettings(state);
    expect(saved).toContain('<option value="high" selected>High</option>');
    expect(saved).not.toContain("Test connection");
  });

  test("effort choices follow the cached selected model", () => {
    const state = view();
    state.data!.defaults.helper = { agent: "codex", model: "another-model" };
    const html = renderAgentSettings(state);
    const effort = html.match(/<select id="defaults-helper-effort"[\s\S]*?<\/select>/)?.[0];
    expect(effort).toContain('<option value="xhigh" >Extra high</option>');
    expect(effort).not.toContain('<option value="high"');
  });

  test("missing catalogs retain saved and default model choices without a runner hint", async () => {
    await withSettingsDom(async (win) => {
      const state = view();
      state.data!.defaults.helper = { agent: "claude", model: null };
      win.document.body.innerHTML = renderAgentSettings({ ...state, catalogs: [] });
      const helper = win.document.querySelector("#defaults-helper-model");
      expect(helper?.querySelector("option[selected]")?.textContent).toBe("Agent default");
      expect(win.document.body.textContent).not.toContain("Sign in on a runner");
    });
  });

  test("a 1M entry is listed next to its standard model and only its selection shows the hint", () => {
    const hint = "1M context uses more of your Claude usage.";
    const withLongContext = (model: string | null) => {
      const current = view();
      current.catalogs[0]!.models.push(
        { id: "opus", name: "Opus 5.5", efforts: [{ id: "high", name: "High" }] },
        {
          id: "opus[1m]",
          name: "Opus 5.5 · 1M context",
          longContext: true,
          efforts: [{ id: "high", name: "High" }],
        },
      );
      current.data!.defaults.helper = { agent: "claude", model };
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
      'id="defaults-helper-model" name="defaults-helper-model" aria-describedby="defaults-helper-model-hint"',
    );
    expect(long).toMatch(
      /<div class="settings-field"><label for="defaults-helper-model">Model<\/label><select[^]*?<\/select><small class="sub" id="defaults-helper-model-hint">1M context uses more of your Claude usage\.<\/small><\/div>/,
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
    expect(failed).toContain("Couldn't load agent settings.</span>");
    expect(failed).toContain('data-settings="reload">Retry</button>');
    expect(renderAgentSettings({ ...view(null), error: "Engine unavailable" })).toContain(
      "Couldn't load agent settings. Engine unavailable",
    );
    expect(renderAgentSettings({ ...view(), catalogError: "x" })).toContain(
      'Couldn\'t load model choices.</span><button class="btn" type="button" data-settings="models">Retry</button>',
    );
    expect(renderAgentSettings({ ...view(), busy: "Saving agent settings…" })).toContain(
      'class="settings-fields" disabled',
    );
    expect(renderAgentSettings({ ...view(), saved: true })).toContain("Agent settings saved");
    const warned = renderAgentSettings({
      ...view(),
      saved: true,
      warnings: ["No active runner has codex signed in and ready to review: <box>."],
    });
    expect(warned).toContain("Agent settings saved");
    expect(warned).toContain("ready to review: &lt;box&gt;.");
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

test("Fast mode shows only for a model with fast support and keeps a hidden saved value", () => {
  const data = settings();
  data.defaults.helper = { agent: "claude", model: "sonnet" };
  data.defaults.reviewerFallback = { agent: "grok", model: "grok-4", fast: true };
  const markup = renderAgentSettings(view(data));
  expect(markup).toContain('id="defaults-helper-fast"');
  expect(markup).toMatch(
    /id="defaults-helper-fast"[^>]*>Fast mode<\/label><small class="sub" id="defaults-helper-fast-hint">Fast applies to agent turns; Paws' short helper turns always run without it\.<\/small>/,
  );
  expect(markup).not.toContain("defaults-reviewerFallback-fast-hint");
  expect(markup).not.toContain('id="defaults-reviewerFallback-fast"');
  expect(markup).toContain("Fast mode isn't available for this model");
  data.defaults.helper.fast = true;
  expect(renderAgentSettings(view(data))).toMatch(/id="defaults-helper-fast"[^>]*checked/);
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

test("admins save agent and model restrictions and see a rejected default by the allowlist", async () => {
  await withSettingsDom(async (win) => {
    const { createAgentSettings } = await import("./agent-settings");
    const data: AgentSettings = { ...settings(), allowed: { models: { grok: ["saved-model"] } } };
    const refusal = "The reviewer default is not allowed for this workspace";
    let submitted: AgentSettings | undefined;
    globalThis.fetch = (async (url, init) => {
      if (String(url).endsWith("/models")) return Response.json({ catalogs: view().catalogs });
      if (init?.method !== "PUT") return Response.json(data);
      submitted = JSON.parse(String(init.body)) as AgentSettings;
      if (!submitted.allowed?.models?.codex?.includes("gpt-5.4"))
        return Response.json({ error: refusal }, { status: 400 });
      return Response.json({ ...submitted, defaults: { ...data.defaults, ...submitted.defaults } });
    }) as typeof fetch;
    const root = win.document.createElement("div") as unknown as HTMLElement;
    win.document.body.appendChild(root as never);
    let completed = Promise.withResolvers<void>();
    let saves = 0;
    const controller = createAgentSettings(
      () => completed.resolve(),
      () => saves++,
    );
    const field = (id: string) => root.querySelector<HTMLInputElement>(`[id="${id}"]`)!;
    const save = async () => {
      completed = Promise.withResolvers<void>();
      root
        .querySelector("form")!
        .dispatchEvent(new win.Event("submit", { bubbles: true }) as never);
      await completed.promise;
    };
    try {
      controller.mount(root, "http://localhost:8787");
      await completed.promise;
      expect(field("allowed-codex-all").checked).toBe(true);
      field("allowed-opencode").click();
      expect(field("allowed-opencode-all").disabled).toBe(true);
      field("allowed-codex-all").click();
      field("allowed-codex-pick-another-model").click();
      await save();
      expect(root.querySelector('#agent-allowlist [role="alert"]')?.textContent).toBe(refusal);
      expect(field("allowed-codex-pick-another-model").checked).toBe(true);
      expect(saves).toBe(0);

      field("allowed-codex-pick-gpt-5.4").click();
      await save();
      expect(submitted?.allowed).toEqual({
        agents: ["claude", "codex", "grok"],
        models: { codex: ["gpt-5.4", "another-model"], grok: ["saved-model"] },
      });
      expect(root.querySelector('#agent-allowlist [role="alert"]')).toBeNull();
      expect(saves).toBe(1);
    } finally {
      controller.mount(root, null);
    }
  });
});

test("preset rows render both roles, add, remove, save and show errors on the row", async () => {
  await withSettingsDom(async (win) => {
    const { createAgentSettings } = await import("./agent-settings");
    const data = {
      ...settings(),
      failoverContext: "recent",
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
    const root = win.document.createElement("div") as unknown as HTMLElement;
    win.document.body.appendChild(root as never);
    createAgentSettings(() => {}).mount(root, "http://localhost:8787");
    await settle();
    root.remove();
    const choices = [...root.querySelectorAll<HTMLInputElement>('[name="failoverContext"]')];
    expect(choices.map((choice) => [choice.value, choice.checked])).toEqual([
      ["note", false],
      ["recent", true],
      ["full", false],
    ]);
    choices[2]!.click();
    expect(root.querySelector<HTMLInputElement>("#preset-0-name")?.value).toBe("Opus");
    expect(root.querySelector('[data-preset-row="0"] strong')?.textContent).toBe("Opus");
    expect(root.querySelector('[data-preset-row="0"]')?.textContent).toContain(
      "Implementer: Claude Code · Sonnet · High effort",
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
    expect(root.querySelector("#preset-0-reviewer-fast")).toBeNull();
    const fast = root.querySelector<HTMLInputElement>("#preset-0-implementer-fast")!;
    fast.checked = true;
    fast.dispatchEvent(new win.Event("change", { bubbles: true }) as never);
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
    expect(body?.failoverContext).toBe("full");
    expect(body?.presets).toEqual({
      Opus: { ...data.presets.Opus, implementer: { ...data.presets.Opus.implementer, fast: true } },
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
    expect(root.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled).toBe(true);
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
    expect(root.querySelector('[data-preset-row="0"] [role="alert"]')?.textContent).toBe(error);
    expect(methods).not.toContain("DELETE");
  });
});

test("a rejected save keeps the draft and focuses the first named role error", async () => {
  await withSettingsDom(async (win) => {
    const { createAgentSettings } = await import("./agent-settings");
    const data = settings();
    data.defaults.implementer = { agent: "codex", model: "another-model" };
    data.defaults.reviewerFallback = { agent: "claude", model: "sonnet" };
    const refusal = "No runner offers claude sonnet for the helper.";
    let loads = 0;
    let saves = 0;
    globalThis.fetch = (async (url, init) => {
      if (String(url).endsWith("/models")) return Response.json({ catalogs: view().catalogs });
      if (init?.method !== "PUT") {
        loads++;
        return Response.json(data);
      }
      saves++;
      expect(JSON.parse(String(init.body)).defaults.helper).toEqual({
        agent: "claude",
        model: "sonnet",
      });
      return Response.json({ error: refusal }, { status: 400 });
    }) as typeof fetch;
    const root = win.document.createElement("div") as unknown as HTMLElement;
    win.document.body.appendChild(root as never);
    let completed = Promise.withResolvers<void>();
    const controller = createAgentSettings(() => completed.resolve());
    const field = (id: string) => root.querySelector<HTMLSelectElement>(`#defaults-${id}`)!;
    const change = (id: string, value: string) => {
      const select = field(id);
      select.value = value;
      select.dispatchEvent(new win.Event("change", { bubbles: true }) as never);
    };
    const submit = () =>
      root
        .querySelector("form")!
        .dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true }) as never);
    try {
      controller.mount(root, "http://localhost:8787");
      await completed.promise;
      change("helper-agent", "claude");
      change("helper-model", "sonnet");
      completed = Promise.withResolvers<void>();
      submit();
      await completed.promise;

      expect(loads).toBe(1);
      expect(saves).toBe(1);
      expect(field("helper-agent").value).toBe("claude");
      expect(field("helper-model").value).toBe("sonnet");
      expect(root.querySelector("#settings-feedback")?.textContent).toBe(refusal);
      const firstError = root.querySelector("#defaults-helper-editor[open] [role=alert]");
      expect(firstError?.textContent).toBe(refusal);
      expect(document.activeElement).toBe(firstError);
    } finally {
      controller.mount(root, null);
    }
  });
});

test("optional defaults load, save, report field errors and clear", async () => {
  await withSettingsDom(async (win) => {
    const { createAgentSettings } = await import("./agent-settings");
    const data = settings();
    data.defaults.reviewerFallback = { agent: "claude", model: "sonnet", effort: "high" };
    data.defaults.helper = { agent: "codex", model: "gpt-5.4" };
    const refusal = "The reviewer fallback must use a different agent than the reviewer";
    const helperError = "No runner offers codex another-model for the helper.";
    let submitted: { defaults: Partial<AgentSettings["defaults"]> } | undefined;
    globalThis.fetch = (async (url, init) => {
      if (String(url).endsWith("/models")) return Response.json({ catalogs: view().catalogs });
      if (init?.method !== "PUT") return Response.json(data);
      submitted = JSON.parse(String(init.body)) as NonNullable<typeof submitted>;
      if (submitted.defaults.helper?.model === "another-model")
        return Response.json({ error: helperError }, { status: 400 });
      return Response.json({
        ...submitted,
        defaults: { ...settings().defaults, ...submitted.defaults },
      });
    }) as typeof fetch;
    const root = win.document.createElement("div") as unknown as HTMLElement;
    win.document.body.appendChild(root as never);
    let completed = Promise.withResolvers<void>();
    const controller = createAgentSettings(() => completed.resolve());
    try {
      controller.mount(root, "http://localhost:8787");
      await completed.promise;
      const field = (id: string) => root.querySelector<HTMLSelectElement>(`#defaults-${id}`)!;
      const change = (id: string, value: string) => {
        const select = field(id);
        select.value = value;
        select.dispatchEvent(new win.Event("change", { bubbles: true }) as never);
      };
      const save = async () => {
        completed = Promise.withResolvers<void>();
        root
          .querySelector("form")!
          .dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true }) as never);
        await completed.promise;
      };

      expect(field("reviewerFallback-agent").value).toBe("claude");
      expect(field("reviewerFallback-model").value).toBe("sonnet");
      expect(field("reviewerFallback-effort").value).toBe("high");
      expect(field("helper-agent").value).toBe("codex");
      expect(field("helper-model").value).toBe("gpt-5.4");
      await save();
      expect(submitted?.defaults).toEqual({
        reviewerFallback: data.defaults.reviewerFallback,
        helper: data.defaults.helper,
      });
      expect(submitted).not.toHaveProperty("applyToWaiting");

      change("reviewerFallback-agent", "codex");
      expect(root.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled).toBe(true);
      expect(submitted?.defaults.reviewerFallback?.agent).toBe("claude");
      expect(root.querySelector("#defaults-reviewerFallback-editor[open]")).not.toBeNull();
      expect(root.querySelector("#defaults-reviewerFallback-error")?.textContent).toBe(refusal);
      expect(field("reviewerFallback-agent").getAttribute("aria-invalid")).toBe("true");
      change("reviewerFallback-agent", "claude");
      change("helper-model", "another-model");
      await save();
      expect(root.querySelector("#defaults-helper-editor[open]")).not.toBeNull();
      expect(root.querySelector("#defaults-helper-error")?.textContent).toBe(helperError);

      expect(field("reviewerFallback-agent").options[0]?.textContent).toBe("None");
      expect(field("helper-agent").options[0]?.textContent).toBe("Same as implementer");
      change("reviewerFallback-agent", "");
      change("helper-agent", "");
      await save();
      expect(submitted?.defaults).toEqual({});
      expect(field("reviewerFallback-agent").value).toBe("");
      expect(field("helper-agent").value).toBe("");

      change("helper-agent", "claude");
      change("helper-model", "sonnet");
      await save();
      expect(submitted?.defaults.helper).toEqual({ agent: "claude", model: "sonnet" });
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
  expect(html).toContain(
    '<div class="mt-2" data-env-source="model"><dt class="text-sm text-muted-foreground">Model</dt><dd class="m-0 text-sm">gpt-5.4<p class="ds-hint">Set by <code>PAWS_DEFAULT_REVIEWER_MODEL</code>. Change it in the service environment.</p></dd></div>',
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
      if (String(url).endsWith("/models")) return Response.json({ catalogs: view().catalogs });
      methods.push(init?.method ?? "GET");
      if (init?.method !== "PUT") return Response.json(data);
      data = settings();
      data.defaults.reviewer.sources = {
        model: { source: "environment", variable: "PAWS_DEFAULT_REVIEWER_MODEL" },
      };
      return Response.json({ error: message }, { status: 409 });
    }) as typeof fetch;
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
      expect(root.querySelector('#settings-feedback [role="alert"]')?.textContent).toBe(message);
      expect(root.querySelector('[data-env-source="model"]')?.textContent).toContain(
        "PAWS_DEFAULT_REVIEWER_MODEL",
      );
    } finally {
      controller.mount(root, null);
    }
  });
});

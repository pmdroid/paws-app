import { contextFacts, contextSection, contextTotal, workspaceContext } from "./workspace-context";
import { readCsrfToken } from "./csrf";
import { esc } from "./format";
import { settingsButtons } from "./settings-forms";
import { paintSettingsActions, settingsStatus, settingsTable } from "./settings-markup";
import { renderMarkup } from "./theme";
import { settingsRow, settingsSection } from "./ui/design-markup";
import {
  blankSetupDraft,
  setupOrigin,
  webhookSetupMarkup,
  type WebhookSetupInvite,
  type WebhookSetupIssue,
} from "./webhook-setup";

type Delivery = {
  eventId: string;
  type: string;
  status: string;
  attemptedAt: string | number | null;
};
type Subscription = {
  id: string;
  url: string;
  projectId: string | null;
  events: string[];
  enabled: boolean;
  verified?: boolean;
  deliveries?: Delivery[];
};
type View = {
  subscriptions: Subscription[];
  projects: { id: string; name: string }[];
  eventTypes: string[];
  setup?: WebhookSetupInvite | null;
  receiverHints?: { invite: string; issued: string }[];
};
type Action = "test" | "enable" | "disable" | "rotate" | "remove";
type Feedback = { text: string; failed?: boolean; id?: string };

const EVENT_LABELS: ReadonlyMap<string, string> = new Map([
  ["question.opened", "Blocking question opened"],
  ["question.answered", "Blocking question answered"],
  ["needs_input.reminder", "Start or approval reminder"],
  ["pull_request.opened", "Pull request opened"],
  ["pull_request.ready", "Pull request ready for review"],
  ["pull_request.merged", "Pull request merged"],
  ["item.failed", "Work failed"],
  ["item.cancelled", "Work cancelled"],
  ["webhook.test", "Endpoint test"],
]);
const ALL_PROJECTS = "All projects";
const DELIVERY: ReadonlyMap<string, Parameters<typeof settingsStatus>> = new Map([
  ["delivered", ["ok", "Delivered"]],
  ["pending", ["off", "Pending"]],
  ["queued", ["off", "Queued"]],
  ["retrying", ["attention", "Pending retry"]],
  ["failed", ["bad", "Failed"]],
  ["skipped", ["off", "Skipped"]],
]);
const LABELS: Record<Action, string> = {
  test: "Send test",
  enable: "Enable",
  disable: "Disable",
  rotate: "Rotate secret",
  remove: "Remove",
};
const SUCCESS: Record<Action, string> = {
  test: "The endpoint accepted the test event.",
  enable: "Webhook enabled.",
  disable: "Webhook disabled.",
  rotate: "Secret rotated. Test the endpoint with the new secret before enabling.",
  remove: "Webhook removed.",
};
const FAILURE: Record<Action, string> = {
  test: "The endpoint didn’t accept the test. Check the URL and signing secret, then try again.",
  enable: "Couldn’t enable this webhook. Test the endpoint first.",
  disable: "Couldn’t disable this webhook.",
  rotate: "Couldn’t rotate the signing secret.",
  remove: "Couldn’t remove this webhook.",
};
const DAY_AND_TIME = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});
const eventLabel = (type: string) => EVENT_LABELS.get(type) ?? type;
const disabled = (off: boolean) => (off ? " disabled" : "");
const timestamp = (value: Delivery["attemptedAt"]) => {
  if (value === null) return "Not yet attempted";
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? "Not recorded" : DAY_AND_TIME.format(parsed);
};

async function request<T>(
  engine: string,
  signal: AbortSignal,
  path = "",
  method = "GET",
  body?: unknown,
): Promise<{ ok: boolean; status: number; value: T | null }> {
  try {
    const response = await fetch(new URL(`/api/settings/webhooks${path}`, engine), {
      method,
      signal,
      cache: "no-store",
      headers: {
        Accept: "application/json",
        ...(method === "GET" ? {} : { "x-paws-csrf": readCsrfToken(document) }),
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return {
      ok: response.ok,
      status: response.status,
      value: response.ok && response.status !== 204 ? ((await response.json()) as T) : null,
    };
  } catch {
    return { ok: false, status: 0, value: null };
  }
}

export function createWebhookSettings() {
  let root: HTMLElement | null = null;
  let header: HTMLElement | null = null;
  let engine: string | null = null;
  let controller = new AbortController();
  let view: View | null = null;
  let secret: string | null = null;
  let confirmation: { id: string; action: "remove" | "rotate" } | null = null;
  let message: Feedback | null = null;
  let setupDraft = blankSetupDraft();
  let setupReveal: WebhookSetupIssue | null = null;
  let setupMessage: Feedback | null = null;
  let busy = false;

  const deliveriesTable = (deliveries: Delivery[]) =>
    settingsTable({
      label: "Recent deliveries",
      columns: [{ label: "Event" }, { label: "Delivery" }, { label: "Last attempt" }],
      rows: deliveries.map((delivery) => ({
        cells: [
          esc(eventLabel(delivery.type)),
          settingsStatus(...(DELIVERY.get(delivery.status) ?? ["off", delivery.status])),
          esc(timestamp(delivery.attemptedAt)),
        ],
      })),
      empty: "No deliveries yet.",
    });

  const notice = (value: Feedback | null) =>
    value
      ? `<div role="${value.failed ? "alert" : "status"}">${settingsStatus(value.failed ? "bad" : "ok", value.text)}</div>`
      : "";
  const activeSetup = () => view?.setup != null;

  const actionButton = (action: Action, id: string, unavailable = false) =>
    `<button class="btn" type="button" data-webhook-action="${action}" data-webhook-id="${esc(id)}"${disabled(busy || secret !== null || setupReveal !== null || unavailable)}>${LABELS[action]}</button>`;

  const confirmationGroup = (action: "remove" | "rotate") =>
    `<div class="settings-stack" role="group" aria-label="Confirm ${LABELS[action].toLowerCase()}"><span>${action === "remove" ? "Remove this subscription and stop sending its events?" : "Replace this key and pause deliveries until the new key is tested?"}</span>${settingsButtons(`<button class="btn primary" type="button" data-webhook-confirm${disabled(busy)}>${LABELS[action]}</button><button class="btn" type="button" data-webhook-cancel${disabled(busy)}>Cancel</button>`)}</div>`;

  const renderSubscriptions = ({ subscriptions, projects }: View) =>
    subscriptions
      .map((sub) => {
        const name =
          sub.projectId === null
            ? ALL_PROJECTS
            : (projects.find((project) => project.id === sub.projectId)?.name ??
              "Unavailable project");
        const state = sub.enabled
          ? settingsStatus("ok", "Enabled")
          : sub.verified
            ? settingsStatus("off", "Disabled")
            : `<div class="settings-stack">${settingsStatus("attention", "Unverified")}<p class="ds-hint">Send a test before you enable it.</p></div>`;
        const buttons = settingsButtons(
          actionButton("test", sub.id) +
            (sub.enabled
              ? actionButton("disable", sub.id)
              : actionButton("enable", sub.id, !sub.verified)) +
            actionButton("rotate", sub.id) +
            actionButton("remove", sub.id),
        );
        return `<section aria-label="Webhook for ${esc(name)}">${settingsRow(
          { label: name, hint: sub.events.map(eventLabel).join(", ") },
          `${state}<code class="break-all">${esc(sub.url)}</code>${confirmation?.id === sub.id ? confirmationGroup(confirmation.action) : buttons}${message?.id === sub.id ? notice(message) : ""}${deliveriesTable(sub.deliveries ?? [])}`,
        )}</section>`;
      })
      .join("");

  const subscriptionsMarkup = () => {
    const secretRow = secret
      ? settingsRow(
          {
            label: "Signing secret",
            controlId: "webhook-secret",
            hint: "Copy it now. Paws won’t show it again.",
          },
          `<input id="webhook-secret" type="text" autocomplete="off" spellcheck="false" readonly aria-describedby="webhook-secret-hint" value="${esc(secret)}">${settingsButtons('<button class="btn" type="button" data-webhook-dismiss>Done</button>')}`,
        )
      : "";
    if (!view)
      return `${secretRow}${settingsRow(
        { label: "Webhooks" },
        message
          ? `${notice(message)}${settingsButtons(`<button type="button" class="btn" data-webhook-refresh${disabled(!engine || busy)}>Try again</button>`)}`
          : '<p class="ds-hint" role="status">Loading webhooks…</p>',
      )}`;
    const about = message?.id;
    const general =
      message && !view.subscriptions.some((sub) => sub.id === about)
        ? settingsRow({ label: "Last change" }, notice(message))
        : "";
    return `${secretRow}${general}${renderSubscriptions(view) || '<p class="settings-empty">No subscriptions configured.</p>'}`;
  };

  const paint = () => {
    if (!root) return;
    const enabled = view?.subscriptions.filter((sub) => sub.enabled).length ?? 0;
    const deliveries = view?.subscriptions.flatMap((sub) => sub.deliveries ?? []) ?? [];
    workspaceContext(
      root,
      view
        ? contextSection(
            "Recent deliveries",
            contextTotal(deliveries.length, "attempts") +
              contextFacts([
                ["Delivered", deliveries.filter((d) => d.status === "delivered").length],
                ["Failed", deliveries.filter((d) => d.status === "failed").length],
                ["Active subscriptions", enabled],
              ]),
          )
        : "",
    );
    paintSettingsActions(
      `<button class="btn compact" type="button" data-webhook-refresh${disabled(!engine || busy || setupReveal !== null)}>Refresh deliveries</button>`,
    );
    const setup =
      view || setupReveal
        ? webhookSetupMarkup({
            invite: view ? view.setup : null,
            projects: view?.projects ?? [],
            eventTypes: view?.eventTypes ?? [],
            eventLabel,
            timestamp,
            draft: setupDraft,
            revealed: setupReveal,
            blocked: busy || secret !== null || setupReveal !== null,
            note: notice(setupMessage),
            receiverHints: view?.receiverHints ?? [],
          })
        : "";
    renderMarkup(
      root,
      `<div ${view ? `data-workspace-status="${enabled ? "Delivery enabled" : "Delivery off"}" data-workspace-tone="${enabled ? "ok" : "mute"}" data-workspace-detail="${enabled} active ${enabled === 1 ? "subscription" : "subscriptions"}"` : ""}>${setup}${settingsSection("Subscriptions")}${subscriptionsMarkup()}</div>`,
    );
    // Invariant: The token is set on the field and never written into the markup.
    const field = root.querySelector<HTMLInputElement>("#webhook-setup-token");
    if (setupReveal && field) field.value = setupReveal.token;
  };

  const refresh = async (target: string, signal: AbortSignal) => {
    const result = await request<View>(target, signal);
    if (signal.aborted) return;
    if (result.ok && result.value) {
      view = result.value;
    } else {
      view = null;
      if (!message?.failed)
        message = {
          text: "Couldn’t load webhooks. Check that you still have workspace admin access.",
          failed: true,
        };
    }
  };

  const load = async () => {
    if (!engine || busy || setupReveal) return;
    const { signal } = controller;
    busy = true;
    message = null;
    paint();
    await refresh(engine, signal);
    if (signal.aborted) return;
    busy = false;
    paint();
  };

  const mutate = async (action: Action, id: string) => {
    if (!engine || !view || busy || secret || setupReveal) return;
    const target = engine;
    const { signal } = controller;
    confirmation = null;
    busy = true;
    message = null;
    paint();
    const scope = `/${encodeURIComponent(id)}`;
    const path = action === "remove" ? scope : `${scope}/${action}`;
    const result = await request<{ secret?: string; ok?: boolean; delivered?: boolean }>(
      target,
      signal,
      path,
      action === "remove" ? "DELETE" : "POST",
    );
    if (signal.aborted) return;
    const ok = result.ok && result.value?.ok !== false && result.value?.delivered !== false;
    if (ok && action === "rotate" && result.value?.secret) secret = result.value.secret;
    message = ok ? { text: SUCCESS[action], id } : { text: FAILURE[action], failed: true, id };
    await refresh(target, signal);
    if (signal.aborted) return;
    busy = false;
    paint();
    if (secret) root?.querySelector<HTMLInputElement>("#webhook-secret")?.select();
  };

  const mutateSetup = async (action: "issue" | "revoke", body?: unknown) => {
    if (!engine || !view || busy || secret || setupReveal || view.setup === undefined) return;
    const target = engine;
    const { signal } = controller;
    setupMessage = null;
    busy = true;
    paint();
    const result = await request<WebhookSetupIssue>(
      target,
      signal,
      "/setup",
      action === "issue" ? "POST" : "DELETE",
      body,
    );
    if (signal.aborted) return;
    if (result.ok && action === "issue" && result.value?.token) {
      setupReveal = result.value;
      setupDraft = blankSetupDraft();
      paint();
      root?.querySelector<HTMLButtonElement>("[data-webhook-setup-copy]")?.focus();
    } else if (result.ok && action === "revoke") {
      setupMessage = { text: "Pending setup token revoked." };
    } else {
      setupMessage = {
        text:
          action === "issue"
            ? result.status === 409
              ? "Another setup token is active. Revoke it before creating a new one."
              : "Couldn’t create a setup token. Check the event selection and callback origin."
            : "Couldn’t revoke this setup token. An already registered webhook must be managed under Subscriptions.",
        failed: true,
      };
    }
    await refresh(target, signal);
    if (signal.aborted) return;
    busy = false;
    paint();
    if (setupReveal) root?.querySelector<HTMLButtonElement>("[data-webhook-setup-copy]")?.focus();
  };

  const clearSetupToken = () => {
    const field = root?.querySelector<HTMLInputElement>("#webhook-setup-token");
    if (field) field.value = "";
    setupReveal = null;
  };

  const onPageHide = () => {
    if (!setupReveal) return;
    clearSetupToken();
    setupMessage = null;
    paint();
  };

  const copySetup = async () => {
    const reveal = setupReveal;
    if (!reveal) return;
    try {
      await window.navigator.clipboard.writeText(reveal.token);
      if (setupReveal !== reveal) return;
      setupMessage = { text: "Setup token copied." };
      paint();
      root?.querySelector<HTMLButtonElement>("[data-webhook-setup-dismiss]")?.focus();
    } catch {
      if (setupReveal !== reveal) return;
      setupMessage = { text: "Clipboard unavailable. The token is selected so you can copy it." };
      paint();
      const field = root?.querySelector<HTMLInputElement>("#webhook-setup-token");
      field?.focus();
      field?.select();
    }
  };

  const handleInput = (event: Event) => {
    const field = event.target as HTMLInputElement | HTMLSelectElement;
    if (field.form?.id !== "webhook-setup-form") return;
    if (field.name === "callbackOrigin") setupDraft.callbackOrigin = field.value;
    if (field.name === "events" && "checked" in field)
      setupDraft.events = field.checked
        ? [...new Set([...setupDraft.events, field.value])]
        : setupDraft.events.filter((type) => type !== field.value);
  };

  const submit = (event: Event) => {
    if ((event.target as HTMLElement).id !== "webhook-setup-form") return;
    event.preventDefault();
    if (busy || secret || setupReveal || activeSetup()) return;
    const { events } = setupDraft;
    const callbackOrigin = setupOrigin(setupDraft.callbackOrigin);
    if (!events.length || callbackOrigin === undefined) {
      setupMessage = {
        text: "Choose at least one event. If set, enter a public HTTPS origin without a path or query.",
        failed: true,
      };
      return paint();
    }
    void mutateSetup("issue", {
      projectId: null,
      events,
      ...(callbackOrigin ? { callbackOrigin } : {}),
    });
  };

  const click = (event: Event) => {
    const button = (event.target as Element).closest<HTMLButtonElement>("button");
    if (!button) return;
    if (button.hasAttribute("data-webhook-setup-copy")) {
      void copySetup();
      return;
    }
    if (button.hasAttribute("data-webhook-setup-dismiss")) {
      clearSetupToken();
      setupMessage = null;
      paint();
      root?.querySelector<HTMLButtonElement>("[data-webhook-setup-revoke]")?.focus();
      return;
    }
    if (busy) return;
    if (button.hasAttribute("data-webhook-setup-revoke")) {
      void mutateSetup("revoke");
      return;
    }
    if (button.hasAttribute("data-webhook-dismiss")) {
      secret = null;
      paint();
      return;
    }
    if (button.hasAttribute("data-webhook-refresh")) {
      void load();
      return;
    }
    if (secret || setupReveal) return;
    if (button.hasAttribute("data-webhook-cancel")) {
      confirmation = null;
      paint();
      return;
    }
    if (button.hasAttribute("data-webhook-confirm") && confirmation) {
      void mutate(confirmation.action, confirmation.id);
      return;
    }
    const id = button.dataset.webhookId;
    const action = button.dataset.webhookAction as Action | undefined;
    if (!id || !action || !Object.hasOwn(LABELS, action)) return;
    if (action === "remove" || action === "rotate") {
      confirmation = { id, action };
      paint();
      return;
    }
    void mutate(action, id);
  };

  return {
    mount(next: HTMLElement | null, nextEngine: string | null) {
      if (root === next && engine === nextEngine) return;
      const handlers = { input: handleInput, change: handleInput, click, submit };
      for (const [name, handler] of Object.entries(handlers)) {
        root?.removeEventListener(name, handler);
        next?.addEventListener(name, handler);
      }
      header?.removeEventListener("click", click);
      header = next && document.querySelector<HTMLElement>("#settings-head-actions");
      header?.addEventListener("click", click);
      const secretField = root?.querySelector<HTMLInputElement>("#webhook-secret");
      if (secretField) {
        secretField.value = "";
        secretField.removeAttribute("value");
      }
      if (root) window.removeEventListener("pagehide", onPageHide);
      clearSetupToken();
      controller.abort();
      controller = new AbortController();
      root = next;
      engine = nextEngine;
      view = null;
      secret = null;
      setupDraft = blankSetupDraft();
      setupMessage = null;
      busy = false;
      confirmation = null;
      message = null;
      if (!root) return;
      window.addEventListener("pagehide", onPageHide);
      if (engine) void load();
      else {
        message = { text: "Connect to your Paws dashboard to manage webhooks.", failed: true };
        paint();
      }
    },
  };
}

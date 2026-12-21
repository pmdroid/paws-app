import { esc } from "./format";

export type WebhookSetupInvite = {
  state: "issued" | "pending" | "completed";
  projectId?: string | null;
  events?: string[];
  callbackOrigin?: string | null;
  expiresAt: number | string;
};
export type WebhookSetupIssue = {
  token: string;
  expiresAt: WebhookSetupInvite["expiresAt"];
};
export type WebhookSetupDraft = {
  events: string[];
  callbackOrigin: string;
};

export const blankSetupDraft = (): WebhookSetupDraft => ({
  events: [],
  callbackOrigin: "",
});

export function setupOrigin(value: string): string | null | undefined {
  const raw = value.trim();
  if (!raw) return null;
  if (!/^https:\/\//i.test(raw) || /[?#]/.test(raw)) return undefined;
  try {
    const url = new URL(raw);
    if (
      url.protocol === "https:" &&
      url.hostname &&
      !url.username &&
      !url.password &&
      url.pathname === "/" &&
      !url.search &&
      !url.hash
    )
      return url.origin;
  } catch {
    return undefined;
  }
  return undefined;
}

export function webhookSetupMarkup(options: {
  invite: WebhookSetupInvite | null;
  projects: readonly { id: string; name: string }[];
  eventTypes: readonly string[];
  eventLabel: (event: string) => string;
  timestamp: (at: WebhookSetupInvite["expiresAt"]) => string;
  draft: WebhookSetupDraft;
  revealed: WebhookSetupIssue | null;
  blocked: boolean;
  note: string;
}) {
  const { invite, projects, eventTypes, eventLabel, timestamp, draft, revealed, blocked, note } =
    options;
  const active = invite && invite.state !== "completed" ? invite : null;
  const locked = blocked ? " disabled" : "";
  const ready = eventTypes.length > 0;
  const expiry = (at: WebhookSetupInvite["expiresAt"]) => esc(timestamp(at));
  const checkboxes = eventTypes
    .map(
      (event) =>
        `<label class="ds-choice"><input name="events" type="checkbox" value="${esc(event)}"${draft.events.includes(event) ? " checked" : ""}><span class="ds-choice-mark ds-choice-checkbox" aria-hidden="true"></span><span>${esc(eventLabel(event))}</span></label>`,
    )
    .join("");
  const form =
    invite || revealed
      ? ""
      : ready
        ? `<form id="webhook-setup-form"><fieldset${locked}>
      <div class="ds-setting"><div><span>Scope</span><p class="ds-hint">Hoot receives selected events from this workspace, including issues without a project. Hoot can filter by project.</p></div><div class="ds-controls"><strong>All projects</strong></div></div>
      <div class="ds-setting"><div><span id="webhook-setup-event-label">Events</span><p class="ds-hint">Hoot receives only the events you select.</p></div><div class="ds-controls" role="group" aria-labelledby="webhook-setup-event-label">${checkboxes}</div></div>
      <div class="ds-setting"><div><label for="webhook-setup-origin">Callback origin (optional)</label><p class="ds-hint">Restrict setup to your Hoot server’s HTTPS origin, without a path or query.</p></div><div class="ds-controls"><input id="webhook-setup-origin" name="callbackOrigin" type="url" autocomplete="off" placeholder="https://hoot.example.com" value="${esc(draft.callbackOrigin)}"></div></div>
      <div class="ds-setting"><div></div><div class="ds-controls"><button class="btn primary" type="submit">Create setup token</button></div></div>
    </fieldset></form>`
        : '<p class="sub">No webhook events are available.</p>';
  const issued = revealed
    ? `<section class="ds-setting" aria-label="New setup token"><div><label for="webhook-setup-token">New setup token</label><p class="ds-hint">Paste it into Hoot under Connections → Paws. Paws won’t show it again. Expires ${expiry(revealed.expiresAt)}.</p></div><div class="ds-controls"><input id="webhook-setup-token" type="text" autocomplete="off" spellcheck="false" readonly><div class="row flex-wrap"><button class="btn primary" type="button" data-webhook-setup-copy>Copy token</button><button class="btn" type="button" data-webhook-setup-dismiss>Done</button></div></div></section>`
    : "";
  const project = projects.find(({ id }) => id === active?.projectId);
  const pending = active
    ? `<section class="ds-setting" aria-label="Pending Hoot setup"><div><h3 class="font-medium">Pending setup token</h3><p class="ds-hint">${active.projectId === null ? "All projects · " : project ? `${esc(project.name)} · ` : ""}Expires ${expiry(active.expiresAt)}${active.callbackOrigin ? ` · ${esc(active.callbackOrigin)}` : ""}</p></div><div class="ds-controls">${active.events ? `<p>${active.events.map((event) => esc(eventLabel(event))).join(", ")}</p>` : ""}<div><button class="btn" type="button" data-webhook-setup-revoke${locked}>Revoke token</button></div></div></section>`
    : "";
  const completed =
    invite?.state === "completed"
      ? `<p class="sub">A callback was registered. Manage it under Subscriptions. You can create another setup token after ${expiry(invite.expiresAt)}.</p>`
      : "";
  return `<section aria-label="Connect Hoot" class="col"><h2 class="ds-settings-section">Connect Hoot</h2><p class="sub">Create a one-time token and paste it into Hoot under Connections → Paws. Hoot verifies its callback before Paws sends any events. The token cannot create or change issues.</p>${note}${issued}${form}${pending}${completed}</section>`;
}

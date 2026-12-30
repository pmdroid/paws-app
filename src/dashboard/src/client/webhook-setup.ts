import { esc } from "./format";
import {
  plainMarkup,
  settingsButtons,
  settingsCheckbox,
  settingsInput,
  settingsSubmitRow,
} from "./settings-forms";
import { settingsStatus } from "./settings-markup";
import { settingsRow, settingsSection } from "./ui/design-markup";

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
  invite: WebhookSetupInvite | null | undefined;
  projects: readonly { id: string; name: string }[];
  eventTypes: readonly string[];
  eventLabel: (event: string) => string;
  timestamp: (at: WebhookSetupInvite["expiresAt"]) => string;
  draft: WebhookSetupDraft;
  revealed: WebhookSetupIssue | null;
  blocked: boolean;
  note: string;
  receiverHints: readonly { invite: string; issued: string }[];
}) {
  const {
    invite,
    projects,
    eventTypes,
    eventLabel,
    timestamp,
    draft,
    revealed,
    blocked,
    note,
    receiverHints,
  } = options;
  // Security: A single-use token goes to one receiver. Never direct a person to paste it into several apps.
  const receiver = receiverHints.length === 1 ? receiverHints[0] : undefined;
  const locked = blocked ? " disabled" : "";
  const canCreate = invite === null && !revealed && eventTypes.length > 0;
  return `<section aria-label="Connect a receiver">${settingsSection("Connect a receiver")}${tokenRow()}${canCreate ? form() : ""}</section>`;

  function tokenRow(): string {
    if (revealed)
      return settingsRow(
        {
          label: "New setup token",
          controlId: "webhook-setup-token",
          hint: `${receiver?.issued ?? "Give it to the service that receives the events."} Paws won’t show it again.`,
        },
        `<input id="webhook-setup-token" type="text" autocomplete="off" spellcheck="false" readonly aria-describedby="webhook-setup-token-hint"><p class="ds-hint">Expires ${esc(timestamp(revealed.expiresAt))}</p>${settingsButtons('<button class="btn primary" type="button" data-webhook-setup-copy>Copy token</button><button class="btn" type="button" data-webhook-setup-dismiss>Done</button>')}${note}`,
      );
    return settingsRow(
      {
        label: "Setup token",
        hint: `${receiver?.invite ?? "Give a one-time token to the service that receives the events."} Its callback is verified before Paws sends any events. The token cannot create or change issues.`,
      },
      tokenState() + (canCreate ? "" : note),
    );
  }

  function tokenState(): string {
    if (invite === undefined) return settingsStatus("off", "Update Paws to create a setup token");
    if (invite === null)
      return settingsStatus("off", canCreate ? "No token" : "No webhook events are available");
    const expires = esc(timestamp(invite.expiresAt));
    if (invite.state === "completed")
      return `<div class="settings-stack">${settingsStatus("ok", "A callback was registered")}<p class="ds-hint">Manage it under Subscriptions. You can create another setup token after ${expires}.</p></div>`;
    const project = projects.find(({ id }) => id === invite.projectId)?.name;
    const details = [
      invite.projectId === null ? "All projects" : project ? esc(project) : "",
      `Expires ${expires}`,
      invite.callbackOrigin ? esc(invite.callbackOrigin) : "",
    ].filter(Boolean);
    const events = invite.events?.map((event) => esc(eventLabel(event))).join(", ");
    return `<div class="settings-stack">${settingsStatus("attention", "Pending setup token")}<p class="ds-hint">${details.join(" · ")}</p>${events ? `<p class="ds-hint">${events}</p>` : ""}</div>${settingsButtons(`<button class="btn" type="button" data-webhook-setup-revoke${locked}>Revoke token</button>`)}`;
  }

  function form(): string {
    const events = eventTypes
      .map((event) =>
        settingsCheckbox(
          `name="events" value="${esc(event)}"${locked}`,
          eventLabel(event),
          draft.events.includes(event),
        ),
      )
      .join("");
    return plainMarkup(
      `<form id="webhook-setup-form">${settingsRow(
        {
          label: "Scope",
          hint: "The receiver gets the events of this workspace, including issues without a project. It can filter by project.",
        },
        "<span>All projects</span>",
      )}${settingsRow(
        { label: "Events", help: "The receiver gets only the events you select." },
        `<div class="settings-checks" role="group" aria-label="Events">${events}</div>`,
      )}${settingsInput({
        id: "webhook-setup-origin",
        label: "Callback origin (optional)",
        help: "Restrict setup to the receiver’s HTTPS origin, without a path or query.",
        attributes: `name="callbackOrigin" type="url" autocomplete="off" placeholder="https://receiver.example.com" value="${esc(draft.callbackOrigin)}"${locked}`,
      })}${settingsSubmitRow(`${note}${settingsButtons(`<button class="btn primary" type="submit"${locked}>Create setup token</button>`)}`)}</form>`,
    );
  }
}

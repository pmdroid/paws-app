import { lookup } from "node:dns/promises";
import { ulid } from "../core";
import type { AlertAdapter, AlertEmailOptions, AlertEmailResult } from "../plugins";
import { publicAddress } from "../public-address";
import { abortable, postWebhook, type DeliveryTransport } from "../workspace-webhooks";
import { dashboardUrl } from "../dashboard-links";
import {
  ALERT_MAX_ATTEMPTS,
  alertsEnabledSteps,
  onlyWorkspaceSteps,
  OutboxFinalDisposition,
  OutboxWait,
  workspaceNameSteps,
  type AlertDelivery,
  type AlertDestinationKind,
  type Db,
  type OutboxDeliveryContext,
  type OutboxRow,
} from "../db";
import { readDestination } from "./stored";

export type ResolveAlertAdapter = (kind: AlertDestinationKind) => Promise<AlertAdapter | null>;
export type AlertDestinationOptions = {
  store: Db;
  secretsDir: string;
  origin: string;
  alertAdapter?: ResolveAlertAdapter | undefined;
  transport?: DeliveryTransport & Pick<AlertEmailOptions, "ca" | "directPort">;
};
type SendOptions = { id: string; signal?: AbortSignal; beforeSend?: () => Promise<boolean> };

class UnconfirmedEmail extends Error {}
const failure = {
  connection: "The mail server refused the connection",
  tls: "The mail server doesn't offer TLS",
  login: "The mail server refused the user name or password",
  sender: "The mail server refused the sender",
  recipient: "The mail server refused a recipient",
  message: "The mail server refused the message",
  unreachable: "The mail server could not be reached over TLS",
};

function finishEmail(result: AlertEmailResult) {
  if (result.kind === "sent") return;
  if (result.kind === "unconfirmed")
    throw new UnconfirmedEmail("The mail server took the email but didn't confirm it.");
  // Why: A retry would duplicate mail for the recipients the server accepted.
  if (result.kind === "partial" && Number.isSafeInteger(result.refused) && result.refused > 0)
    throw new OutboxFinalDisposition(
      "dead",
      `The email went out, but the mail server refused ${result.refused} of the recipients.`,
    );
  if (result.kind === "failed" && Object.hasOwn(failure, result.reason)) {
    const code = Number.isSafeInteger(result.code) ? ` (code ${result.code})` : "";
    throw new Error(`${failure[result.reason]}${code}.`);
  }
  throw new Error("The email package could not confirm delivery.");
}

export async function sendAlert(
  { store, secretsDir, origin, transport, alertAdapter }: AlertDestinationOptions,
  kind: AlertDestinationKind,
  { workspaceId, title, text }: AlertDelivery,
  { id, signal: outer, beforeSend }: SendOptions,
) {
  const deadline = AbortSignal.timeout(25_000);
  const signal = outer ? AbortSignal.any([outer, deadline]) : deadline;
  const adapter = await alertAdapter?.(kind);
  const missing = () =>
    new OutboxWait(
      `Install or enable the ${kind} alerts package under Workspace › Plugins.`,
      60_000,
    );
  if (!adapter || adapter.kind !== kind) throw missing();
  const read = () => readDestination(secretsDir, workspaceId, kind);
  const saved = await read();
  if (!saved) throw new Error("Save the destination first.");
  const workspace = await store.run((q) => workspaceNameSteps(q, workspaceId));
  if (workspace === null)
    throw new OutboxFinalDisposition("dropped", "This workspace no longer exists.");
  const message = {
    id,
    workspace,
    title,
    text,
    link: dashboardUrl(origin, "/costs"),
    test: !beforeSend,
  };
  let stopped: unknown;
  const current = async () => {
    try {
      if (
        (await beforeSend?.()) === false ||
        JSON.stringify(await read()) !== JSON.stringify(saved)
      )
        throw new Error("The alert destination changed. Try again.");
      if ((await alertAdapter?.(kind)) !== adapter) throw missing();
      signal.throwIfAborted();
      return true;
    } catch (cause) {
      stopped = cause;
      return false;
    }
  };
  if (adapter.kind === "chat" && "service" in saved) {
    if (!adapter.services.some((s) => s.id === saved.service))
      throw new Error("Choose a supported chat service.");
    let status;
    try {
      const body = JSON.stringify(adapter.format(saved.service, message));
      status = await postWebhook(
        {
          url: saved.url,
          id: ulid(),
          timestamp: Date.now(),
          body,
          secret: null,
          signal,
          beforeSend: current,
        },
        transport,
      );
    } catch {
      // Security: Both a transport error and a remote reply can repeat the secret URL.
      throw stopped ?? new Error("The chat service could not be reached at a public address.");
    }
    if (status < 200 || status > 299)
      throw new Error(`The chat service refused the message with status ${status}.`);
    return;
  }
  if (adapter.kind !== "email" || !("host" in saved)) throw missing();
  // Security: Pin the address checked by Paws. Only an admin of the sole workspace can reach private mail servers.
  const privateAllowed = (await store.run(onlyWorkspaceSteps)) === workspaceId;
  let address = saved.host;
  if (!privateAllowed) {
    const found = await abortable(lookup(saved.host, { all: true }), signal).catch(() => []);
    if (!found[0] || !found.every(publicAddress))
      throw new Error("The mail server could not be reached at a public address.");
    address = found[0].address;
  }
  const check = async () =>
    (await current()) && (!privateAllowed || (await store.run(onlyWorkspaceSteps)) === workspaceId);
  if (!(await check())) throw stopped ?? new Error("The mail server is no longer available.");
  let result;
  try {
    if (adapter.invalidAddress({ sender: saved.sender, recipients: saved.recipients }))
      throw new Error();
    result = await adapter.send(saved, message, {
      address,
      signal,
      beforeSend: check,
      ca: transport?.ca,
      directPort: transport?.directPort,
    });
  } catch {
    throw stopped ?? new Error("The email package could not send the message.");
  }
  if (stopped) throw stopped;
  finishEmail(result);
}

export function alertDeliverer(options: AlertDestinationOptions) {
  return async (row: OutboxRow, context: OutboxDeliveryContext) => {
    const alert = row.payload as AlertDelivery;
    const kind = row.op as AlertDestinationKind;
    const beforeSend = async () => {
      if (!(await options.store.run((q) => alertsEnabledSteps(q, alert.workspaceId, kind))))
        throw new OutboxFinalDisposition("dropped", "These alerts are off.");
      return context.isCurrent();
    };
    await beforeSend();
    // Why: A second try after a restart keeps its ID, so a mailbox can tell that it is the same email.
    await sendAlert(options, kind, alert, {
      id: `paws-${alert.workspaceId}-${row.id}`,
      signal: context.signal,
      beforeSend,
    }).catch((cause) => {
      // Why: A server that takes the email and never confirms it would send a copy with each try.
      const waits = Math.max(0, row.maxAttempts - ALERT_MAX_ATTEMPTS);
      if (cause instanceof UnconfirmedEmail && row.attempts - waits >= 3)
        throw new OutboxFinalDisposition("dead", cause.message);
      throw cause;
    });
  };
}

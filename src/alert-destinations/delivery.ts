import { dashboardUrl } from "../dashboard-links";
import {
  alertsEnabledSteps,
  onlyWorkspaceSteps,
  OutboxFinalDisposition,
  workspaceNameSteps,
  type AlertDelivery,
  type AlertDestinationKind,
  type Db,
  type OutboxDeliveryContext,
  type OutboxRow,
} from "../db";
import type { DeliveryTransport } from "../workspace-webhooks";
import { sendChat } from "./chat";
import { sendEmail } from "./email";
import { UnconfirmedEmail, type SmtpOptions } from "./smtp";
import { readDestination } from "./stored";

export type AlertDestinationOptions = {
  store: Db;
  secretsDir: string;
  origin: string;
  transport?: DeliveryTransport & Pick<SmtpOptions, "ca" | "directPort">;
};
type SendOptions = { id: string; signal?: AbortSignal; beforeSend?: () => Promise<boolean> };

export async function sendAlert(
  { store, secretsDir, origin, transport }: AlertDestinationOptions,
  kind: AlertDestinationKind,
  { workspaceId, title, text }: AlertDelivery,
  { id, signal, beforeSend }: SendOptions,
) {
  const read = () => readDestination(secretsDir, workspaceId, kind);
  const saved = await read();
  if (!saved) throw new Error("Save the destination first.");
  const workspace = (await store.run((q) => workspaceNameSteps(q, workspaceId))) ?? "Paws";
  const message = { workspace, title, text, link: dashboardUrl(origin, "/costs") };
  const options = {
    ...(signal && { signal }),
    // Why: An admin can change the destination while Paws connects to the old one.
    beforeSend: async () =>
      JSON.stringify(await read()) === JSON.stringify(saved) && (await beforeSend?.()) !== false,
  };
  if ("service" in saved) await sendChat(saved, message, options, transport);
  else {
    // Security: The admin of the only workspace runs this Paws. With more than one, a workspace admin may not reach into its network.
    const publicOnly = (await store.run(onlyWorkspaceSteps)) !== workspaceId;
    const refused = await sendEmail(saved, message, id, {
      ...options,
      publicOnly,
      ca: transport?.ca,
      directPort: transport?.directPort,
    });
    // Why: The others have the email, so another try would only send it to them again.
    if (refused > 0)
      throw new OutboxFinalDisposition(
        "dead",
        `The email went out, but the mail server refused ${refused} of the recipients.`,
      );
  }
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
      if (cause instanceof UnconfirmedEmail && row.attempts >= 3)
        throw new OutboxFinalDisposition("dead", cause.message);
      throw cause;
    });
  };
}

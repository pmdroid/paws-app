import { dashboardUrl } from "../dashboard-links";
import {
  alertDestinationsSteps,
  OutboxFinalDisposition,
  workspaceNameSteps,
  type AlertDelivery,
  type Db,
  type OutboxDeliveryContext,
  type OutboxRow,
} from "../db";
import type { DeliveryTransport } from "../workspace-webhooks";
import { readChatDestination, sendChat, type AlertMessage } from "./chat";

export type AlertDestinationOptions = {
  store: Db;
  secretsDir: string;
  origin: string;
  transport?: DeliveryTransport;
};

export async function alertMessage(
  { store, origin }: AlertDestinationOptions,
  alert: AlertDelivery,
): Promise<AlertMessage> {
  const workspace = (await store.run((q) => workspaceNameSteps(q, alert.workspaceId))) ?? "Paws";
  return {
    workspace,
    title: alert.title,
    text: alert.text,
    link: dashboardUrl(origin, "/costs"),
  };
}

export function alertDeliverer(options: AlertDestinationOptions) {
  const { store, secretsDir, transport } = options;
  return async (row: OutboxRow, context: OutboxDeliveryContext) => {
    const alert = row.payload as AlertDelivery;
    const destination = async () => {
      const on = await store.run((q) => alertDestinationsSteps(q, alert.workspaceId));
      if (!on.chat) throw new OutboxFinalDisposition("dropped", "Chat alerts are off.");
      const saved = await readChatDestination(secretsDir, alert.workspaceId);
      if (!saved) throw new Error("No chat address is saved.");
      return saved;
    };
    const chat = await destination();
    // Why: An admin can change the address while its host name is looked up.
    const beforeSend = async () =>
      (await destination()).url === chat.url && (await context.isCurrent());
    await sendChat(
      chat,
      await alertMessage(options, alert),
      { signal: context.signal, beforeSend },
      transport,
    );
  };
}
